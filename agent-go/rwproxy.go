package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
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
	gridMin            = -112 // 2^-14 ~ 61 мкс (значения меньше попадают в первую корзину)
	gridMax            = 56   // 2^7 = 128 с (больше - только в +Inf)
	numLeBounds        = gridMax - gridMin + 1
	rwProxyConcurrency = 4
	rawPrevSweepEvery  = time.Minute
	rawPrevTTL         = 3 * time.Minute
)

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
			cell := int(math.Ceil(m-1e-9)) - gridMin
			switch {
			case cell < 0:
				per[0] += c
			case cell >= numLeBounds:
				// выше сетки: учитывается только в +Inf (через общий count)
			default:
				per[cell] += c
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
		if l.Name == "k6lab_internal" && l.Value == "1" {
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

type rawHistState struct {
	per      [numLeBounds]float64
	count    float64
	sum      float64
	lastTs   int64
	lastSeen time.Time
}

type aggHistState struct {
	metric string
	base   []Label
	per    [numLeBounds]float64
	count  float64
	sum    float64
	lastTs int64
}

// keepK6ClassicHistLabel оставляет на классических корзинах _bucket/_count/_sum гистограмм k6 только метки,
// нужные для расчёта перцентилей и ошибок по сценариям. Высококардинальные метки запросов (name, url, tenant, status и др.)
// остаются на обычных счётчиках (k6_http_reqs_total), но не умножаются на 172 серии корзин le (иначе при 600 тенантах × 7 генераторах
// число серий _bucket превышает лимит 300 000 в VictoriaMetrics).
func keepK6ClassicHistLabel(k string) bool {
	switch k {
	case "test_run_id", "test_script", "generator", "scenario", "expected_response", "op":
		return true
	default:
		return false
	}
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

// RWProxy - локальный приёмник remote write на время одного run.
type RWProxy struct {
	URL       string // куда k6 должен отправлять метрики
	classic   bool
	keep      map[string]bool
	allow     []string
	upstream  string
	headers   map[string]string
	srv       *http.Server
	tr        *http.Transport
	client    *http.Client
	sem       chan struct{}
	sendMu    sync.Mutex // сериализует конвертацию и отправку батчей в upstream (исключает HTTP 400 out of order sample)
	mu        sync.Mutex
	rawPrev   map[string]*rawHistState
	aggState  map[string]*aggHistState
	lastSweep time.Time
	Converted atomic.Int64
	Forwarded atomic.Int64
	Failed    atomic.Int64
}

func newRWProxyState(keep map[string]bool, allow []string) *RWProxy {
	var allowCopy []string
	if len(allow) > 0 {
		allowCopy = append([]string(nil), allow...)
	}
	return &RWProxy{
		classic:  true,
		keep:     keep,
		allow:    allowCopy,
		rawPrev:  make(map[string]*rawHistState),
		aggState: make(map[string]*aggHistState),
	}
}

// StartRWProxyWithOpts запускает локальный приёмник remote write с заданными настройками до старта приёма запросов.
func StartRWProxyWithOpts(upstream string, headers map[string]string, classic bool, allow []string, keepHistograms []string) (*RWProxy, error) {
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
		upstream: upstream,
		classic:  classic,
		keep:     keep,
		allow:    allowCopy,
		headers:  headers,
		tr:       tr,
		client:   &http.Client{Timeout: 20 * time.Second, Transport: tr},
		sem:      make(chan struct{}, rwProxyConcurrency),
		rawPrev:  make(map[string]*rawHistState),
		aggState: make(map[string]*aggHistState),
	}
	p.URL = fmt.Sprintf("http://%s/api/v1/write", ln.Addr().String())
	mux := http.NewServeMux()
	mux.HandleFunc("/", p.handle)
	p.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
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

	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	body, err := snappy.Decode(nil, raw)
	raw = nil
	if err != nil {
		http.Error(w, "snappy: "+err.Error(), http.StatusBadRequest)
		return
	}
	series, err := parseWriteRequest(body)
	body = nil
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	p.sendMu.Lock()
	defer p.sendMu.Unlock()

	var out []TimeSeries
	if p.classic {
		var conv int
		out, conv = p.convertClassicAggregated(series)
		p.Converted.Add(int64(conv))
	} else {
		p.mu.Lock()
		keep, allow := p.keep, p.allow
		p.mu.Unlock()
		out = filterSeriesNative(series, keep, allow)
	}
	series = nil
	if len(out) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	payload := encodeSnappyWriteRequest(out)
	raw, body, series, out = nil, nil, nil, nil

	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, p.upstream, bytes.NewReader(payload))
	if err != nil {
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
		p.Failed.Add(1)
		http.Error(w, "upstream: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	if resp.StatusCode/100 != 2 {
		p.Failed.Add(1)
		logf("remote write в Prometheus отклонён: HTTP %d %s", resp.StatusCode, string(bytes.TrimSpace(msg)))
		// 4xx - данные некорректны (повтор бессмыслен), 5xx - пусть k6 повторит
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(msg)
		return
	}
	p.Forwarded.Add(1)
	w.WriteHeader(http.StatusNoContent)
}

// convertClassicAggregated преобразует native histograms в классические серии _bucket{le}/_count/_sum,
// предварительно суммируя накопительные дельты гистограмм k6_* по сценариям (схлопывая высококардинальные метки
// name/url/tenant/status, которые иначе умножаются на 172 серии корзин le). Обычные счётчики проходят со всеми метками.
func (p *RWProxy) convertClassicAggregated(in []TimeSeries) (out []TimeSeries, converted int) {
	p.mu.Lock()
	defer p.mu.Unlock()

	now := time.Now()
	if p.lastSweep.IsZero() {
		p.lastSweep = now
	} else if now.Sub(p.lastSweep) >= rawPrevSweepEvery {
		for k, st := range p.rawPrev {
			if time.Since(st.lastSeen) > rawPrevTTL {
				delete(p.rawPrev, k)
			}
		}
		p.lastSweep = now
	}

	var touchedKeys []string
	var touchedMaxTs map[string]int64
	var curPer [numLeBounds]float64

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
		rawBase := make([]Label, 0, len(ts.Labels))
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
					out = append(out, TimeSeries{Labels: lbl, Samples: []Sample{{curPer[i], t}}})
				}
				inf := buildSortedLabels2(rawBase, nameBucketLbl, Label{"le", "+Inf"})
				out = append(out, TimeSeries{Labels: inf, Samples: []Sample{{h.Count, t}}})
				out = append(out, TimeSeries{Labels: buildSortedLabels1(rawBase, Label{"__name__", countName}), Samples: []Sample{{h.Count, t}}})
				out = append(out, TimeSeries{Labels: buildSortedLabels1(rawBase, Label{"__name__", sumName}), Samples: []Sample{{h.Sum, t}}})
				converted++
			}
			continue
		}

		rawKey := sortedLabelsKey(name, rawBase)
		var aggBase []Label
		for _, l := range rawBase {
			if keepK6ClassicHistLabel(l.Name) {
				aggBase = append(aggBase, l)
			}
		}
		aggKey := sortedLabelsKey(name, aggBase)
		agg, ok := p.aggState[aggKey]
		if !ok {
			agg = &aggHistState{
				metric: name,
				base:   aggBase,
			}
			p.aggState[aggKey] = agg
		}

		for _, h := range ts.Histograms {
			t := h.Ts
			if t == 0 && len(ts.Samples) > 0 {
				t = ts.Samples[0].Ts
			}
			prev, hasPrev := p.rawPrev[rawKey]
			if hasPrev {
				if t > 0 && prev.lastTs > 0 && t < prev.lastTs {
					prev.lastSeen = now
					continue
				}
				if t == prev.lastTs && h.Count == prev.count {
					prev.lastSeen = now
					continue
				}
			}
			fillBucketsPerCell(h, &curPer)
			if !hasPrev || h.Count < prev.count-1e-9 {
				for j, v := range curPer {
					agg.per[j] += v
				}
				agg.count += h.Count
				agg.sum += h.Sum
			} else {
				for j, v := range curPer {
					if d := v - prev.per[j]; d > 0 {
						agg.per[j] += d
					}
				}
				if d := h.Count - prev.count; d > 0 {
					agg.count += d
				}
				if d := h.Sum - prev.sum; d > 0 {
					agg.sum += d
				}
			}
			if hasPrev {
				prev.per = curPer
				prev.count = h.Count
				prev.sum = h.Sum
				prev.lastTs = t
				prev.lastSeen = now
			} else {
				p.rawPrev[rawKey] = &rawHistState{
					per:      curPer,
					count:    h.Count,
					sum:      h.Sum,
					lastTs:   t,
					lastSeen: now,
				}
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
			converted++
		}
	}

	if len(touchedKeys) > 0 {
		need := len(out) + len(touchedKeys)*(numLeBounds+3)
		if cap(out) < need {
			grown := make([]TimeSeries, len(out), need)
			copy(grown, out)
			out = grown
		}
	}

	for _, aggKey := range touchedKeys {
		agg := p.aggState[aggKey]
		t := touchedMaxTs[aggKey]
		if agg.lastTs > 0 && t <= agg.lastTs {
			t = agg.lastTs + 1
		}
		agg.lastTs = t
		bucketName := agg.metric + "_bucket"
		countName := agg.metric + "_count"
		sumName := agg.metric + "_sum"
		nameBucketLbl := Label{"__name__", bucketName}
		cum := 0.0
		for i, v := range agg.per {
			cum += v
			lbl := buildSortedLabels2(agg.base, nameBucketLbl, Label{"le", leLabels[i]})
			out = append(out, TimeSeries{Labels: lbl, Samples: []Sample{{cum, t}}})
		}
		infCount := math.Max(agg.count, cum)
		inf := buildSortedLabels2(agg.base, nameBucketLbl, Label{"le", "+Inf"})
		out = append(out, TimeSeries{Labels: inf, Samples: []Sample{{infCount, t}}})
		out = append(out, TimeSeries{Labels: buildSortedLabels1(agg.base, Label{"__name__", countName}), Samples: []Sample{{infCount, t}}})
		out = append(out, TimeSeries{Labels: buildSortedLabels1(agg.base, Label{"__name__", sumName}), Samples: []Sample{{agg.sum, t}}})
	}
	return out, converted
}
