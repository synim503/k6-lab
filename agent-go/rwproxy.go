package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/golang/snappy"
)

// Режим «классические гистограммы»: k6 отправляет метрики не в Prometheus, а локальному приёмнику агента. Приёмник заменяет
// native histograms обычными сериями <имя>_bucket{le=...}, <имя>_count, <имя>_sum и пересылает запрос в Prometheus.
// Классические серии принимает любой Prometheus без флагов, а перцентили по ним считаются тем же histogram_quantile
// по суммированным (между генераторами) корзинам - то есть корректно.
//
// Границы le образуют сетку 2^(m/8): они совпадают с границами корзин native histogram любой схемы <= 3 (по умолчанию в k6
// схема 3, фактор ~1.09), поэтому пересчёт точный, без размазывания счётчиков между корзинами.

const (
	gridMin              = -112 // 2^-14 ~ 61 мкс (значения меньше попадают в первую корзину)
	gridMax              = 56   // 2^7 = 128 с (больше - только в +Inf)
	numLeBounds          = gridMax - gridMin + 1
	rwProxyConcurrency   = 4
	rwBodyReadTimeout    = 15 * time.Second
	maxRWCompressedBytes = 64 << 20
	maxRWDecodedBytes    = 128 << 20
	maxPooledRWBufBytes  = 16 << 20
	maxRawPrevSeries     = 250_000
	evictWarnMinInterval = time.Minute
)

var rwReadBufPool = sync.Pool{
	New: func() any {
		return bytes.NewBuffer(make([]byte, 0, 64*1024))
	},
}

func putRWReadBuf(b *bytes.Buffer) {
	if b == nil || b.Cap() > maxPooledRWBufBytes {
		return
	}
	b.Reset()
	rwReadBufPool.Put(b)
}

var rwByteSlicePool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, 256*1024)
		return &b
	},
}

func getPooledBytes(minLen int) *[]byte {
	bp := rwByteSlicePool.Get().(*[]byte)
	if cap(*bp) < minLen {
		*bp = make([]byte, minLen)
	} else {
		*bp = (*bp)[:minLen]
	}
	return bp
}

func putPooledBytes(bp *[]byte) {
	if bp == nil || cap(*bp) > maxPooledRWBufBytes {
		return
	}
	*bp = (*bp)[:0]
	rwByteSlicePool.Put(bp)
}

var leBounds = func() []float64 {
	out := make([]float64, 0, numLeBounds)
	for m := gridMin; m <= gridMax; m++ {
		out = append(out, math.Pow(2, float64(m)/8))
	}
	return out
}()

var leLabels = func() []string {
	out := make([]string, len(leBounds))
	for i, b := range leBounds {
		out[i] = strconv.FormatFloat(b, 'g', 6, 64)
	}
	return out
}()

// fillBucketsPerCell заполняет ненакопительные счётчики попаданий по ячейкам сетки le (без +Inf) без аллокаций в куче.
func fillBucketsPerCell(h NativeHistogram, per *[numLeBounds]float64) {
	*per = [numLeBounds]float64{}
	per[0] = h.ZeroCount
	if len(h.PosSpans) == 0 || len(h.PosCounts) == 0 {
		return
	}
	scale := 8 / math.Pow(2, float64(h.Schema))
	idx := int64(0)
	pos := 0
	for _, sp := range h.PosSpans {
		idx += int64(sp.Offset)
		for k := uint32(0); k < sp.Length && pos < len(h.PosCounts); k++ {
			c := h.PosCounts[pos]
			pos++
			// верхняя граница корзины idx: 2^(idx/2^schema) = 2^(m/8), m = idx*8/2^schema
			m := float64(idx) * scale
			switch {
			case math.IsNaN(m):
				// некорректная схема / переполнение: пропускаем корзину
			case m <= float64(gridMin):
				per[0] += c
			case m > float64(gridMax):
				// выше сетки: учитывается только в +Inf (через общий count)
			default:
				cell := int(math.Ceil(m-1e-9)) - gridMin
				if cell <= 0 {
					per[0] += c
				} else if cell < numLeBounds {
					per[cell] += c
				}
			}
			idx++
		}
	}
}

func fillBucketsToClassic(h NativeHistogram, cumOut *[numLeBounds]float64) {
	fillBucketsPerCell(h, cumOut)
	cum := 0.0
	for i := range cumOut {
		cum += cumOut[i]
		cumOut[i] = cum
	}
}

// bucketsToClassic: накопительные счётчики для сетки le (без +Inf).
func bucketsToClassic(h NativeHistogram) []float64 {
	var arr [numLeBounds]float64
	fillBucketsToClassic(h, &arr)
	out := make([]float64, numLeBounds)
	copy(out, arr[:])
	return out
}

// allowed: подходит ли имя метрики под одну из масок (* - любая последовательность символов).
func allowed(name string, patterns []string) bool {
	for _, p := range patterns {
		if ok, _ := path.Match(p, name); ok {
			return true
		}
	}
	return false
}

// isInternalSeries: служебные запросы обёртки k6-lab (например, опрос локального плана весов) не должны попадать в Prometheus.
func isInternalSeries(labels []Label) bool {
	for _, l := range labels {
		if l.Name == "k6lab_internal" && (l.Value == "1" || strings.EqualFold(l.Value, "true")) {
			return true
		}
		if l.Name == "name" && l.Value == "k6lab_live_ctrl" {
			return true
		}
	}
	return false
}

// buildSortedLabels1 создаёт отсортированный слайс меток одним make из уже отсортированного base + одной метки l1.
func buildSortedLabels1(base []Label, l1 Label) []Label {
	lbl := make([]Label, 0, len(base)+1)
	placed := false
	for _, b := range base {
		if !placed && l1.Name <= b.Name {
			lbl = append(lbl, l1)
			placed = true
		}
		lbl = append(lbl, b)
	}
	if !placed {
		lbl = append(lbl, l1)
	}
	return lbl
}

// buildSortedLabels2 создаёт отсортированный слайс меток одним make из уже отсортированного base + двух меток (l1.Name < l2.Name).
func buildSortedLabels2(base []Label, l1, l2 Label) []Label {
	lbl := make([]Label, 0, len(base)+2)
	p1, p2 := false, false
	for _, b := range base {
		if !p1 && l1.Name <= b.Name {
			lbl = append(lbl, l1)
			p1 = true
		}
		if !p2 && l2.Name <= b.Name {
			lbl = append(lbl, l2)
			p2 = true
		}
		lbl = append(lbl, b)
	}
	if !p1 {
		lbl = append(lbl, l1)
	}
	if !p2 {
		lbl = append(lbl, l2)
	}
	return lbl
}

// filterSeriesNative фильтрует метрики и native histograms по keep и allow, сохраняя native histograms без конвертации в классические корзины.
func filterSeriesNative(in []TimeSeries, keep map[string]bool, allow []string) []TimeSeries {
	var out []TimeSeries
	for _, ts := range in {
		if isInternalSeries(ts.Labels) {
			continue
		}
		name := ""
		for _, l := range ts.Labels {
			if l.Name == "__name__" {
				name = l.Value
				break
			}
		}
		if len(ts.Histograms) == 0 {
			if len(ts.Samples) == 0 {
				continue
			}
			if len(allow) > 0 && !allowed(name, allow) {
				continue
			}
			out = append(out, TimeSeries{Labels: ts.Labels, Samples: ts.Samples})
			continue
		}
		if keep != nil && !keep[name] {
			continue
		}
		if len(allow) > 0 && !allowed(name, allow) {
			continue
		}
		out = append(out, TimeSeries{Labels: ts.Labels, Samples: ts.Samples, Histograms: ts.Histograms})
	}
	return out
}

type cellCount struct {
	idx uint8
	val float64
}

type rawHistState struct {
	cells    []cellCount
	count    float64
	sum      float64
	lastTs   int64
	lastSeen time.Time
	seenSeq  uint64
}

func packSparseCells(per *[numLeBounds]float64) []cellCount {
	nz := 0
	for _, v := range per {
		if v != 0 {
			nz++
		}
	}
	if nz == 0 {
		return nil
	}
	cells := make([]cellCount, 0, nz)
	for i, v := range per {
		if v != 0 {
			cells = append(cells, cellCount{idx: uint8(i), val: v})
		}
	}
	return cells
}

type aggHistLabels struct {
	buckets [numLeBounds][]Label
	inf     []Label
	count   []Label
	sum     []Label
}

func newAggHistLabels(metric string, base []Label) *aggHistLabels {
	lbls := &aggHistLabels{}
	nameBucketLbl := Label{"__name__", metric + "_bucket"}
	for i := 0; i < numLeBounds; i++ {
		lbls.buckets[i] = buildSortedLabels2(base, nameBucketLbl, Label{"le", leLabels[i]})
	}
	lbls.inf = buildSortedLabels2(base, nameBucketLbl, Label{"le", "+Inf"})
	lbls.count = buildSortedLabels1(base, Label{"__name__", metric + "_count"})
	lbls.sum = buildSortedLabels1(base, Label{"__name__", metric + "_sum"})
	return lbls
}

type aggHistState struct {
	metric string
	base   []Label
	labels *aggHistLabels
	cum    [numLeBounds]float64
	count  float64
	sum    float64
	lastTs int64
}

// keepK6ClassicHistLabel оставляет на классических корзинах _bucket/_count/_sum гистограмм k6 только структурные низкокардинальные метки,
// нужные для расчёта перцентилей и ошибок по сценариям/группам/методам/сервисам/фазам. Высококардинальные метки запросов (name, url, tenant, status и др.)
// остаются на обычных счётчиках (k6_http_reqs_total), но не умножаются на 172 серии корзин le.
func keepK6ClassicHistLabel(k string) bool {
	switch k {
	case "test_run_id", "test_script", "generator", "scenario", "expected_response", "op", "phase",
		"group", "method", "proto", "subproto", "service":
		return true
	default:
		return false
	}
}

func buildExtraLabelSet(keys []string) map[string]bool {
	if len(keys) == 0 {
		return nil
	}
	m := make(map[string]bool, len(keys))
	for _, raw := range keys {
		k := strings.TrimSpace(raw)
		if k == "" || k == "__name__" || k == "le" {
			continue
		}
		m[k] = true
	}
	if len(m) == 0 {
		return nil
	}
	return m
}

func sortedLabelsKey(metric string, sorted []Label) string {
	var b strings.Builder
	b.Grow(len(metric) + len(sorted)*24)
	b.WriteString(metric)
	for _, l := range sorted {
		b.WriteByte(0)
		b.WriteString(l.Name)
		b.WriteByte('=')
		b.WriteString(l.Value)
	}
	return b.String()
}

type rwTicket struct {
	ready    chan struct{}
	signaled bool
	released bool
}

type classicStageTx struct {
	rawUpdates map[string]*rawHistState
	rawTouched map[string]time.Time
	aggUpdates map[string]*aggHistState
	converted  int
	now        time.Time
}

// RWProxy - локальный приёмник remote write на время одного run.
type RWProxy struct {
	URL         string // куда k6 должен отправлять метрики
	classic     bool
	keep        map[string]bool
	allow       []string
	extraLabels map[string]bool
	upstream    string
	headers     map[string]string
	srv         *http.Server
	tr          *http.Transport
	client      *http.Client
	sem         chan struct{}

	gateMu      sync.Mutex
	ticketQueue []*rwTicket

	sendMu        sync.Mutex // сериализует конвертацию и отправку батчей в upstream (исключает HTTP 400 out of order sample)
	mu            sync.Mutex
	rawPrev       map[string]*rawHistState
	aggState      map[string]*aggHistState
	maxRawPrev    int
	seenCounter   uint64
	lastEvictWarn time.Time

	Converted atomic.Int64
	Forwarded atomic.Int64
	Failed    atomic.Int64
}

func newRWProxyState(keep map[string]bool, allow []string, keepLabels ...string) *RWProxy {
	var allowCopy []string
	if len(allow) > 0 {
		allowCopy = append([]string(nil), allow...)
	}
	return &RWProxy{
		classic:     true,
		keep:        keep,
		allow:       allowCopy,
		extraLabels: buildExtraLabelSet(keepLabels),
		rawPrev:     make(map[string]*rawHistState),
		aggState:    make(map[string]*aggHistState),
		maxRawPrev:  maxRawPrevSeries,
	}
}

// StartRWProxyWithOpts запускает локальный приёмник remote write с заданными настройками до старта приёма запросов.
func StartRWProxyWithOpts(upstream string, headers map[string]string, classic bool, allow []string, keepHistograms []string, keepLabels ...string) (*RWProxy, error) {
	u, err := url.Parse(upstream)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("некорректный URL Prometheus remote write: %q", upstream)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	tr := &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     60 * time.Second,
	}
	var keep map[string]bool
	if len(keepHistograms) > 0 {
		keep = make(map[string]bool, len(keepHistograms))
		for _, n := range keepHistograms {
			keep[n] = true
		}
	}
	var allowCopy []string
	if len(allow) > 0 {
		allowCopy = append([]string(nil), allow...)
	}
	p := &RWProxy{
		upstream:    upstream,
		classic:     classic,
		keep:        keep,
		allow:       allowCopy,
		extraLabels: buildExtraLabelSet(keepLabels),
		headers:     headers,
		tr:          tr,
		client:      &http.Client{Timeout: 20 * time.Second, Transport: tr},
		sem:         make(chan struct{}, rwProxyConcurrency),
		rawPrev:     make(map[string]*rawHistState),
		aggState:    make(map[string]*aggHistState),
		maxRawPrev:  maxRawPrevSeries,
	}
	p.URL = fmt.Sprintf("http://%s/api/v1/write", ln.Addr().String())
	mux := http.NewServeMux()
	mux.HandleFunc("/", p.handle)
	p.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() { _ = p.srv.Serve(ln) }()
	return p, nil
}

// keepHistograms - имена гистограмм, которые пересылать (пусто - все).
func StartRWProxy(upstream string, headers map[string]string, keepHistograms ...string) (*RWProxy, error) {
	return StartRWProxyWithOpts(upstream, headers, true, nil, keepHistograms)
}

// SetClassic включает или выключает преобразование native histograms в классические серии _bucket{le} (по умолчанию true).
func (p *RWProxy) SetClassic(classic bool) {
	p.sendMu.Lock()
	p.mu.Lock()
	p.classic = classic
	p.mu.Unlock()
	p.sendMu.Unlock()
}

// SetAllow задаёт белый список масок метрик, которые пересылаются в Prometheus (пусто - все).
func (p *RWProxy) SetAllow(patterns []string) {
	var cp []string
	if len(patterns) > 0 {
		cp = append([]string(nil), patterns...)
	}
	p.sendMu.Lock()
	p.mu.Lock()
	p.allow = cp
	p.mu.Unlock()
	p.sendMu.Unlock()
}

// SetKeepLabels задаёт дополнительные имена тегов запуска (Prepare.Tags), сохраняемых на классических гистограммах.
func (p *RWProxy) SetKeepLabels(keys []string) {
	extra := buildExtraLabelSet(keys)
	p.sendMu.Lock()
	p.mu.Lock()
	p.extraLabels = extra
	p.mu.Unlock()
	p.sendMu.Unlock()
}

func (p *RWProxy) Close() {
	if p == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if p.srv != nil {
		_ = p.srv.Shutdown(ctx)
	}
	if p.tr != nil {
		p.tr.CloseIdleConnections()
	}
}

func (p *RWProxy) acquireTicket() *rwTicket {
	t := &rwTicket{ready: make(chan struct{})}
	p.gateMu.Lock()
	p.ticketQueue = append(p.ticketQueue, t)
	if p.ticketQueue[0] == t {
		t.signaled = true
		close(t.ready)
	}
	p.gateMu.Unlock()
	return t
}

func (p *RWProxy) releaseTicket(t *rwTicket) {
	p.gateMu.Lock()
	t.released = true
	for len(p.ticketQueue) > 0 && p.ticketQueue[0].released {
		p.ticketQueue[0] = nil
		p.ticketQueue = p.ticketQueue[1:]
	}
	if len(p.ticketQueue) == 0 {
		p.ticketQueue = nil
	} else if head := p.ticketQueue[0]; !head.signaled {
		head.signaled = true
		close(head.ready)
	}
	p.gateMu.Unlock()
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func shouldCommitUpstreamStatus(code int) bool {
	if code/100 == 2 {
		return true
	}
	return code >= 400 && code < 500 && code != http.StatusTooManyRequests && code != http.StatusRequestTimeout
}

func (p *RWProxy) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	select {
	case p.sem <- struct{}{}:
		defer func() { <-p.sem }()
	case <-r.Context().Done():
		return
	}

	// Захватываем FIFO-билет ДО чтения тела и распаковки snappy, чтобы конкурентные запросы входили в p.sendMu строго в порядке прихода.
	ticket := p.acquireTicket()
	defer p.releaseTicket(ticket)

	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(rwBodyReadTimeout))

	rawBuf := rwReadBufPool.Get().(*bytes.Buffer)
	rawBuf.Reset()
	if cl := r.ContentLength; cl > 0 && cl <= maxPooledRWBufBytes && int(cl)+bytes.MinRead > rawBuf.Cap() {
		rawBuf.Grow(int(cl) + bytes.MinRead)
	}
	_, err := rawBuf.ReadFrom(io.LimitReader(r.Body, maxRWCompressedBytes+1))
	if err != nil {
		putRWReadBuf(rawBuf)
		if isTimeoutError(err) || errors.Is(r.Context().Err(), context.DeadlineExceeded) {
			p.Failed.Add(1)
			http.Error(w, "read timeout: "+err.Error(), http.StatusServiceUnavailable)
			return
		}
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	raw := rawBuf.Bytes()
	if len(raw) > maxRWCompressedBytes {
		putRWReadBuf(rawBuf)
		http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
		return
	}

	dLen, err := snappy.DecodedLen(raw)
	if err != nil || dLen < 0 || dLen > maxRWDecodedBytes {
		putRWReadBuf(rawBuf)
		if err == nil && dLen > maxRWDecodedBytes {
			http.Error(w, "snappy decoded payload too large", http.StatusRequestEntityTooLarge)
		} else {
			msg := "corrupt input"
			if err != nil {
				msg = err.Error()
			}
			http.Error(w, "snappy: "+msg, http.StatusBadRequest)
		}
		return
	}
	decBufPtr := getPooledBytes(dLen)
	body, err := snappy.Decode(*decBufPtr, raw)
	*decBufPtr = body
	putRWReadBuf(rawBuf)
	rawBuf, raw = nil, nil
	if err != nil {
		putPooledBytes(decBufPtr)
		http.Error(w, "snappy: "+err.Error(), http.StatusBadRequest)
		return
	}
	if len(body) > maxRWDecodedBytes {
		putPooledBytes(decBufPtr)
		http.Error(w, "snappy decoded payload too large", http.StatusRequestEntityTooLarge)
		return
	}

	p.mu.Lock()
	classicHint := p.classic
	p.mu.Unlock()

	series, err := parseWriteRequestOpts(body, !classicHint)
	putPooledBytes(decBufPtr)
	decBufPtr, body = nil, nil
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	select {
	case <-ticket.ready:
	case <-r.Context().Done():
		return
	}

	p.sendMu.Lock()
	defer p.sendMu.Unlock()

	p.mu.Lock()
	classic := p.classic
	keep, allow := p.keep, p.allow
	p.mu.Unlock()

	var out []TimeSeries
	var stageTx *classicStageTx
	if classic {
		out, stageTx = p.stageClassicAggregated(series)
	} else {
		out = filterSeriesNative(series, keep, allow)
	}
	series = nil
	if len(out) == 0 {
		if stageTx != nil {
			p.commitClassicStage(stageTx)
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	encBufPtr := getPooledBytes(0)
	payload := encodeSnappyWriteRequestTo(*encBufPtr, out)
	*encBufPtr = payload
	out = nil

	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, p.upstream, bytes.NewReader(payload))
	if err != nil {
		putPooledBytes(encBufPtr)
		p.Failed.Add(1)
		http.Error(w, "upstream request: "+err.Error(), http.StatusInternalServerError)
		return
	}
	req.Header.Set("Content-Encoding", "snappy")
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set("X-Prometheus-Remote-Write-Version", "0.1.0")
	for k, v := range p.headers {
		req.Header.Set(k, v)
	}
	resp, err := p.client.Do(req)
	if err != nil {
		// Сетевая ошибка / таймаут: p.rawPrev и p.aggState НЕ изменялись, поэтому ретрай k6 не потеряет гистограммы.
		// Буфер encBufPtr намеренно не возвращаем в пул, если транспорт ещё мог читать req.Body при отмене контекста.
		p.Failed.Add(1)
		http.Error(w, "upstream: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	putPooledBytes(encBufPtr)
	if shouldCommitUpstreamStatus(resp.StatusCode) && stageTx != nil {
		p.commitClassicStage(stageTx)
		p.Converted.Add(int64(stageTx.converted))
	}
	if resp.StatusCode/100 != 2 {
		p.Failed.Add(1)
		logf("remote write в Prometheus отклонён: HTTP %d %s", resp.StatusCode, string(bytes.TrimSpace(msg)))
		// Неретраибельные 4xx (кроме 408/429) зафиксированы выше; на 5xx/429/408 состояние не коммитится, чтобы ретрай k6 прошёл без потерь.
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(msg)
		return
	}
	p.Forwarded.Add(1)
	w.WriteHeader(http.StatusNoContent)
}

func (p *RWProxy) keepHistLabelLocked(k string) bool {
	if keepK6ClassicHistLabel(k) {
		return true
	}
	return p.extraLabels != nil && p.extraLabels[k]
}

// convertClassicAggregated преобразует native histograms в классические серии и сразу фиксирует состояние (используется в прямых unit-тестах).
func (p *RWProxy) convertClassicAggregated(in []TimeSeries) (out []TimeSeries, converted int) {
	out, tx := p.stageClassicAggregated(in)
	p.commitClassicStage(tx)
	return out, tx.converted
}

// stageClassicAggregated вычисляет выходные классические серии _bucket{le}/_count/_sum и подготавливает дельту состояния
// БЕЗ мутации p.rawPrev и p.aggState до успешного ответа upstream.
func (p *RWProxy) stageClassicAggregated(in []TimeSeries) (out []TimeSeries, tx *classicStageTx) {
	p.mu.Lock()
	defer p.mu.Unlock()

	now := time.Now()
	tx = &classicStageTx{now: now}

	var touchedKeys []string
	var touchedMaxTs map[string]int64
	var curPer [numLeBounds]float64
	var curCum [numLeBounds]float64
	var prevCum [numLeBounds]float64
	var effCum [numLeBounds]float64
	var effPer [numLeBounds]float64

	lookupRaw := func(key string) (*rawHistState, bool) {
		if tx.rawUpdates != nil {
			if st, ok := tx.rawUpdates[key]; ok {
				return st, true
			}
		}
		st, ok := p.rawPrev[key]
		return st, ok
	}

	touchRawSeen := func(key string) {
		if tx.rawUpdates != nil {
			if st, ok := tx.rawUpdates[key]; ok {
				st.lastSeen = now
				return
			}
		}
		if tx.rawTouched == nil {
			tx.rawTouched = make(map[string]time.Time)
		}
		tx.rawTouched[key] = now
	}

	stageAgg := func(aggKey, name string, aggBase []Label) *aggHistState {
		if tx.aggUpdates != nil {
			if st, ok := tx.aggUpdates[aggKey]; ok {
				return st
			}
		} else {
			tx.aggUpdates = make(map[string]*aggHistState)
		}
		if orig, ok := p.aggState[aggKey]; ok {
			cp := *orig
			tx.aggUpdates[aggKey] = &cp
			return &cp
		}
		baseCopy := append([]Label(nil), aggBase...)
		st := &aggHistState{
			metric: name,
			base:   baseCopy,
			labels: newAggHistLabels(name, baseCopy),
		}
		tx.aggUpdates[aggKey] = st
		return st
	}

	for _, ts := range in {
		if isInternalSeries(ts.Labels) {
			continue
		}
		if len(ts.Histograms) == 0 {
			if len(ts.Samples) > 0 {
				if len(p.allow) > 0 {
					ok := false
					for _, l := range ts.Labels {
						if l.Name == "__name__" && allowed(l.Value, p.allow) {
							ok = true
							break
						}
					}
					if !ok {
						continue
					}
				}
				out = append(out, TimeSeries{Labels: ts.Labels, Samples: ts.Samples})
			}
			continue
		}
		name := ""
		var rawScratch [16]Label
		rawBase := rawScratch[:0]
		if len(ts.Labels) > len(rawScratch) {
			rawBase = make([]Label, 0, len(ts.Labels))
		}
		for _, l := range ts.Labels {
			if l.Name == "__name__" {
				name = l.Value
			} else {
				rawBase = append(rawBase, l)
			}
		}
		if p.keep != nil && !p.keep[name] {
			continue
		}
		if len(p.allow) > 0 && !allowed(name, p.allow) {
			continue
		}
		if !isLabelsSorted(rawBase) {
			sort.Slice(rawBase, func(i, j int) bool { return rawBase[i].Name < rawBase[j].Name })
		}
		if !strings.HasPrefix(name, "k6_") {
			const samplesPerHist = numLeBounds + 3
			need := len(out) + len(ts.Histograms)*samplesPerHist
			if cap(out) < need {
				grown := make([]TimeSeries, len(out), need)
				copy(grown, out)
				out = grown
			}
			histSlab := make([]Sample, len(ts.Histograms)*samplesPerHist)
			slabIdx := 0
			bucketName := name + "_bucket"
			countName := name + "_count"
			sumName := name + "_sum"
			nameBucketLbl := Label{"__name__", bucketName}
			for _, h := range ts.Histograms {
				t := h.Ts
				if t == 0 && len(ts.Samples) > 0 {
					t = ts.Samples[0].Ts
				}
				fillBucketsToClassic(h, &curPer)
				for i := range curPer {
					lbl := buildSortedLabels2(rawBase, nameBucketLbl, Label{"le", leLabels[i]})
					histSlab[slabIdx] = Sample{Value: curPer[i], Ts: t}
					out = append(out, TimeSeries{Labels: lbl, Samples: histSlab[slabIdx : slabIdx+1 : slabIdx+1]})
					slabIdx++
				}
				inf := buildSortedLabels2(rawBase, nameBucketLbl, Label{"le", "+Inf"})
				histSlab[slabIdx] = Sample{Value: h.Count, Ts: t}
				out = append(out, TimeSeries{Labels: inf, Samples: histSlab[slabIdx : slabIdx+1 : slabIdx+1]})
				slabIdx++
				histSlab[slabIdx] = Sample{Value: h.Count, Ts: t}
				out = append(out, TimeSeries{Labels: buildSortedLabels1(rawBase, Label{"__name__", countName}), Samples: histSlab[slabIdx : slabIdx+1 : slabIdx+1]})
				slabIdx++
				histSlab[slabIdx] = Sample{Value: h.Sum, Ts: t}
				out = append(out, TimeSeries{Labels: buildSortedLabels1(rawBase, Label{"__name__", sumName}), Samples: histSlab[slabIdx : slabIdx+1 : slabIdx+1]})
				slabIdx++
				tx.converted++
			}
			continue
		}

		rawKey := sortedLabelsKey(name, rawBase)
		var aggScratch [16]Label
		aggBase := aggScratch[:0]
		if len(rawBase) > len(aggScratch) {
			aggBase = make([]Label, 0, len(rawBase))
		}
		for _, l := range rawBase {
			if p.keepHistLabelLocked(l.Name) {
				aggBase = append(aggBase, l)
			}
		}
		aggKey := sortedLabelsKey(name, aggBase)
		var agg *aggHistState

		for _, h := range ts.Histograms {
			t := h.Ts
			if t == 0 && len(ts.Samples) > 0 {
				t = ts.Samples[0].Ts
			}
			prev, hasPrev := lookupRaw(rawKey)
			if hasPrev {
				if t > 0 && prev.lastTs > 0 && t < prev.lastTs {
					touchRawSeen(rawKey)
					continue
				}
				if t == prev.lastTs && h.Count == prev.count {
					touchRawSeen(rawKey)
					continue
				}
			}
			if agg == nil {
				agg = stageAgg(aggKey, name, aggBase)
			}
			fillBucketsPerCell(h, &curPer)
			running := 0.0
			for j, v := range curPer {
				running += v
				curCum[j] = running
			}
			if !hasPrev || h.Count < prev.count-1e-9 {
				for j, c := range curCum {
					agg.cum[j] += c
					if j > 0 && agg.cum[j] < agg.cum[j-1] {
						agg.cum[j] = agg.cum[j-1]
					}
				}
				agg.count += h.Count
				agg.sum += h.Sum
				effPer = curPer
			} else {
				pi := 0
				prevRunning := 0.0
				for j := 0; j < numLeBounds; j++ {
					if pi < len(prev.cells) && int(prev.cells[pi].idx) == j {
						prevRunning += prev.cells[pi].val
						pi++
					}
					prevCum[j] = prevRunning
				}
				for j := 0; j < numLeBounds; j++ {
					if dCum := curCum[j] - prevCum[j]; dCum > 0 {
						agg.cum[j] += dCum
					}
					if j > 0 && agg.cum[j] < agg.cum[j-1] {
						agg.cum[j] = agg.cum[j-1]
					}
					effCum[j] = math.Max(prevCum[j], curCum[j])
					if j == 0 {
						effPer[0] = effCum[0]
					} else {
						d := effCum[j] - effCum[j-1]
						if d < 0 {
							d = 0
						}
						effPer[j] = d
					}
				}
				if d := h.Count - prev.count; d > 0 {
					agg.count += d
				}
				if d := h.Sum - prev.sum; d > 0 {
					agg.sum += d
				}
			}
			if tx.rawUpdates == nil {
				tx.rawUpdates = make(map[string]*rawHistState)
			}
			tx.rawUpdates[rawKey] = &rawHistState{
				cells:    packSparseCells(&effPer),
				count:    h.Count,
				sum:      h.Sum,
				lastTs:   t,
				lastSeen: now,
			}
			if touchedMaxTs == nil {
				touchedMaxTs = make(map[string]int64)
			}
			if prevMax, seen := touchedMaxTs[aggKey]; !seen {
				touchedKeys = append(touchedKeys, aggKey)
				touchedMaxTs[aggKey] = t
			} else if t > prevMax {
				touchedMaxTs[aggKey] = t
			}
			tx.converted++
		}
	}

	const samplesPerClassicHist = numLeBounds + 3
	var sampleSlab []Sample
	if len(touchedKeys) > 0 {
		totalSamples := len(touchedKeys) * samplesPerClassicHist
		need := len(out) + totalSamples
		if cap(out) < need {
			grown := make([]TimeSeries, len(out), need)
			copy(grown, out)
			out = grown
		}
		sampleSlab = make([]Sample, totalSamples)
	}

	slabPos := 0
	for _, aggKey := range touchedKeys {
		agg := tx.aggUpdates[aggKey]
		t := touchedMaxTs[aggKey]
		if agg.lastTs > 0 && t <= agg.lastTs {
			t = agg.lastTs + 1
		}
		agg.lastTs = t
		lbls := agg.labels
		if lbls == nil {
			lbls = newAggHistLabels(agg.metric, agg.base)
			agg.labels = lbls
		}
		lastCum := 0.0
		for i, c := range agg.cum {
			if c < lastCum {
				c = lastCum
			}
			lastCum = c
			sampleSlab[slabPos] = Sample{Value: c, Ts: t}
			out = append(out, TimeSeries{Labels: lbls.buckets[i], Samples: sampleSlab[slabPos : slabPos+1 : slabPos+1]})
			slabPos++
		}
		infCount := math.Max(agg.count, lastCum)
		sampleSlab[slabPos] = Sample{Value: infCount, Ts: t}
		out = append(out, TimeSeries{Labels: lbls.inf, Samples: sampleSlab[slabPos : slabPos+1 : slabPos+1]})
		slabPos++
		sampleSlab[slabPos] = Sample{Value: infCount, Ts: t}
		out = append(out, TimeSeries{Labels: lbls.count, Samples: sampleSlab[slabPos : slabPos+1 : slabPos+1]})
		slabPos++
		sampleSlab[slabPos] = Sample{Value: agg.sum, Ts: t}
		out = append(out, TimeSeries{Labels: lbls.sum, Samples: sampleSlab[slabPos : slabPos+1 : slabPos+1]})
		slabPos++
	}
	return out, tx
}

func (p *RWProxy) commitClassicStage(tx *classicStageTx) {
	if tx == nil || (len(tx.rawUpdates) == 0 && len(tx.rawTouched) == 0 && len(tx.aggUpdates) == 0) {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	for k, seenAt := range tx.rawTouched {
		if st, ok := p.rawPrev[k]; ok {
			st.lastSeen = seenAt
			p.seenCounter++
			st.seenSeq = p.seenCounter
		}
	}
	for k, st := range tx.rawUpdates {
		p.seenCounter++
		st.seenSeq = p.seenCounter
		p.rawPrev[k] = st
	}
	for k, agg := range tx.aggUpdates {
		p.aggState[k] = agg
	}

	limit := p.maxRawPrev
	if limit <= 0 {
		limit = maxRawPrevSeries
	}
	if len(p.rawPrev) > limit {
		p.evictOldestRawPrevLocked(limit, tx.now)
	}
}

func (p *RWProxy) evictOldestRawPrevLocked(limit int, now time.Time) {
	target := limit - limit/16
	if target < 0 {
		target = 0
	}
	dropCount := len(p.rawPrev) - target
	if dropCount <= 0 {
		return
	}
	type cand struct {
		key      string
		lastSeen time.Time
		seenSeq  uint64
	}
	all := make([]cand, 0, len(p.rawPrev))
	for k, st := range p.rawPrev {
		all = append(all, cand{key: k, lastSeen: st.lastSeen, seenSeq: st.seenSeq})
	}
	sort.Slice(all, func(i, j int) bool {
		if !all[i].lastSeen.Equal(all[j].lastSeen) {
			return all[i].lastSeen.Before(all[j].lastSeen)
		}
		return all[i].seenSeq < all[j].seenSeq
	})
	for i := 0; i < dropCount && i < len(all); i++ {
		delete(p.rawPrev, all[i].key)
	}
	if now.IsZero() {
		now = time.Now()
	}
	if p.lastEvictWarn.IsZero() || now.Sub(p.lastEvictWarn) >= evictWarnMinInterval {
		p.lastEvictWarn = now
		logf("RWProxy: число уникальных серий гистограмм превысило аварийный потолок %d, вытеснено %d старейших записей", limit, dropCount)
	}
}
