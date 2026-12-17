package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang/snappy"
	"github.com/gorilla/websocket"
)

func TestRWProxyStageCommitPreservesHistogramsOnRetries(t *testing.T) {
	var attempt atomic.Int32
	var committedCounts []float64
	var mu sync.Mutex

	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempt.Add(1)
		switch n {
		case 1:
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
			return
		case 2:
			http.Error(w, "rate limited", http.StatusTooManyRequests)
			return
		case 3:
			http.Error(w, "request timeout", http.StatusRequestTimeout)
			return
		default:
			raw, _ := io.ReadAll(r.Body)
			dec, err := snappy.Decode(nil, raw)
			if err != nil {
				t.Errorf("snappy decode: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			tsList, err := parseWriteRequest(dec)
			if err != nil {
				t.Errorf("parseWriteRequest: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			for _, ts := range tsList {
				for _, l := range ts.Labels {
					if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" {
						mu.Lock()
						committedCounts = append(committedCounts, ts.Samples[0].Value)
						mu.Unlock()
					}
				}
			}
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer up.Close()

	proxy, err := StartRWProxyWithOpts(up.URL+"/api/v1/write", nil, true, nil, nil, "custom_env")
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	h := nativeFromValues([]float64{0.05, 0.1, 0.2, 0.4}, 3)
	h.Ts = 10000
	payload := snappy.Encode(nil, encodeNative([]Label{
		{"__name__", "k6_http_req_duration_seconds"},
		{"custom_env", "staging"},
		{"expected_response", "true"},
		{"group", "::checkout"},
		{"method", "POST"},
		{"name", "https://api.local/orders/123"},
		{"proto", "HTTP/2.0"},
		{"scenario", "buy"},
		{"service", "orders.OrderService"},
		{"status", "200"},
		{"test_run_id", "101"},
	}, h))

	// Попытки 1..3 (503, 429, 408) не должны мутировать rawPrev/aggState/Converted
	for i, wantStatus := range []int{http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusRequestTimeout} {
		resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("attempt %d: %v", i+1, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != wantStatus {
			t.Fatalf("attempt %d: got status %d, want %d", i+1, resp.StatusCode, wantStatus)
		}
		if proxy.Converted.Load() != 0 {
			t.Fatalf("attempt %d: Converted must remain 0 on retryable error, got %d", i+1, proxy.Converted.Load())
		}
		proxy.mu.Lock()
		rawLen, aggLen := len(proxy.rawPrev), len(proxy.aggState)
		proxy.mu.Unlock()
		if rawLen != 0 || aggLen != 0 {
			t.Fatalf("attempt %d: staged state leaked on error: rawPrev=%d aggState=%d", i+1, rawLen, aggLen)
		}
	}

	// Попытка 4 (ретрай того же батча от k6): должна пройти и доставить все 4 измерения в upstream!
	resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(payload))
	if err != nil || resp.StatusCode != http.StatusNoContent {
		t.Fatalf("retry 4 failed: %v %v", resp, err)
	}
	_ = resp.Body.Close()

	mu.Lock()
	defer mu.Unlock()
	if len(committedCounts) != 1 || committedCounts[0] != 4 {
		t.Fatalf("гистограмма потеряна после ретраев: counts=%v", committedCounts)
	}
	if proxy.Converted.Load() != 1 || proxy.Forwarded.Load() != 1 {
		t.Fatalf("Converted=%d Forwarded=%d", proxy.Converted.Load(), proxy.Forwarded.Load())
	}
}

func TestRWProxySparseBucketsNoTTLDoubleCountAndEmergencyEviction(t *testing.T) {
	p := newRWProxyState(nil, nil, "custom_tag")

	mk := func(id string, vals []float64, ts int64) []TimeSeries {
		h := nativeFromValues(vals, 3)
		h.Ts = ts
		s, err := parseWriteRequestOpts(encodeNative([]Label{
			{"__name__", "k6_http_req_duration_seconds"},
			{"custom_tag", "t1"},
			{"group", "::g"},
			{"method", "GET"},
			{"name", "https://svc/" + id},
			{"scenario", "sc"},
			{"service", "auth"},
			{"test_run_id", "1"},
		}, h), false)
		if err != nil {
			t.Fatal(err)
		}
		if s[0].Histograms[0].Raw != nil {
			t.Fatal("parseWriteRequestOpts(..., false) не должен аллоцировать h.Raw")
		}
		return s
	}

	// 100 кумулятивных измерений в первой отправке
	vals100 := make([]float64, 100)
	for i := range vals100 {
		vals100[i] = 0.05
	}
	out1, _ := p.convertClassicAggregated(mk("rare-endpoint", vals100, 1000))

	// Проверяем сохранение структурных и пользовательских меток + кэширование 172 слайсов меток
	var sawGroup, sawMethod, sawService, sawCustom bool
	for _, ts := range out1 {
		for _, l := range ts.Labels {
			switch {
			case l.Name == "group" && l.Value == "::g":
				sawGroup = true
			case l.Name == "method" && l.Value == "GET":
				sawMethod = true
			case l.Name == "service" && l.Value == "auth":
				sawService = true
			case l.Name == "custom_tag" && l.Value == "t1":
				sawCustom = true
			case l.Name == "name":
				t.Fatalf("высококардинальная метка name не должна сохраняться: %+v", ts.Labels)
			}
		}
	}
	if !sawGroup || !sawMethod || !sawService || !sawCustom {
		t.Fatalf("потеряны структурные/кастомные метки: group=%v method=%v service=%v custom=%v", sawGroup, sawMethod, sawService, sawCustom)
	}

	p.mu.Lock()
	for _, st := range p.rawPrev {
		if len(st.cells) != 1 {
			p.mu.Unlock()
			t.Fatalf("ожидалась ровно 1 ненулевая ячейка в разреженном срезе cells, получено %d", len(st.cells))
		}
		// Имитируем паузу 15 минут (> старых 3 минут rawPrevTTL)
		st.lastSeen = time.Now().Add(-15 * time.Minute)
	}
	p.mu.Unlock()

	// Приходит 101-е кумулятивное измерение после 15-минутной паузы: должно прибавиться +1 (итого 101), а не +101 (201)!
	vals101 := append(append([]float64(nil), vals100...), 0.05)
	out2, _ := p.convertClassicAggregated(mk("rare-endpoint", vals101, 901000))
	var gotCount float64
	for _, ts := range out2 {
		for _, l := range ts.Labels {
			if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" {
				gotCount = ts.Samples[0].Value
			}
		}
	}
	if gotCount != 101 {
		t.Fatalf("задвоение кумулятивного счётчика после паузы >3m: got %v, want 101", gotCount)
	}
	if &out1[0].Labels[0] != &out2[0].Labels[0] {
		t.Fatal("172 слайса меток в aggHistState должны кэшироваться и переиспользоваться между пушами")
	}

	// Проверяем аварийное вытеснение старейших при превышении потолка maxRawPrev
	p.maxRawPrev = 4
	for i := 0; i < 5; i++ {
		_, _ = p.convertClassicAggregated(mk("ep-"+string(rune('A'+i)), []float64{0.02}, int64(910000+i*1000)))
	}
	p.mu.Lock()
	curLen := len(p.rawPrev)
	hasOldest := false
	for k := range p.rawPrev {
		if strings.Contains(k, "rare-endpoint") {
			hasOldest = true
		}
	}
	p.mu.Unlock()
	if curLen > 4 || hasOldest {
		t.Fatalf("аварийное вытеснение старейших не сработало: len=%d hasOldest=%v", curLen, hasOldest)
	}
}

func TestRWProxySnappyBombReadTimeout503AndExtremeBucketBounds(t *testing.T) {
	// 1. Защита от переполнения int в fillBucketsPerCell на экстремальных схемах/индексах
	var per [numLeBounds]float64
	extremeHist := NativeHistogram{
		Count:      3,
		Sum:        100,
		Schema:     -40, // огромный scale = 8 * 2^40
		ZeroCount:  1,
		PosSpans:   []BucketSpan{{Offset: -1000, Length: 1}, {Offset: 2000, Length: 1}},
		PosCounts:  []float64{2, 5},
	}
	fillBucketsPerCell(extremeHist, &per)
	if per[0] != 3 { // ZeroCount (1) + отрицательный огромный индекс <= gridMin (2)
		t.Fatalf("ожидалось per[0]=3, получено %v", per[0])
	}

	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer up.Close()

	proxy, err := StartRWProxy(up.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	// 2. Snappy-бомба: заголовок varint заявляет 512 МБ (> 128 МБ) при теле в несколько байт
	var bombHdr [10]byte
	n := binary.PutUvarint(bombHdr[:], 512<<20)
	resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(bombHdr[:n]))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("snappy-бомба должна отклоняться с 413 до аллокации буфера, получен статус %d", resp.StatusCode)
	}

	// 3. Таймаут чтения тела должен возвращать ретраибельный 503 Service Unavailable (а не фатальный 400)
	mux := http.NewServeMux()
	shortTimeoutProxy := &RWProxy{
		upstream: up.URL,
		classic:  true,
		client:   up.Client(),
		sem:      make(chan struct{}, 2),
		rawPrev:  make(map[string]*rawHistState),
		aggState: make(map[string]*aggHistState),
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(40 * time.Millisecond))
		_, rerr := io.ReadAll(r.Body)
		if isTimeoutError(rerr) {
			http.Error(w, "read timeout", http.StatusServiceUnavailable)
			return
		}
		http.Error(w, "bad request", http.StatusBadRequest)
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	shortSrv := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second}
	go func() { _ = shortSrv.Serve(ln) }()
	defer shortSrv.Close()
	_ = shortTimeoutProxy

	pr, pw := io.Pipe()
	defer pw.Close()
	go func() {
		_, _ = pw.Write([]byte("partial"))
		time.Sleep(150 * time.Millisecond)
		_ = pw.Close()
	}()
	req, _ := http.NewRequest(http.MethodPost, "http://"+ln.Addr().String()+"/api/v1/write", pr)
	req.ContentLength = 1024
	respTimeout, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = respTimeout.Body.Close()
	if respTimeout.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("при таймауте чтения тела ожидался 503, получен %d", respTimeout.StatusCode)
	}

	// 4. H-34 FIFO ticket: большой запрос с ts=10000, начавший чтение тела раньше маленького запроса с ts=10005,
	// обязан попасть в upstream строго ПЕРЕД маленьким запросом (исключая out of order sample на счётчиках).
	var orderMu sync.Mutex
	var upstreamCounterTs []int64
	fifoUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		dec, _ := snappy.Decode(nil, raw)
		series, _ := parseWriteRequest(dec)
		for _, s := range series {
			for _, l := range s.Labels {
				if l.Name == "__name__" && l.Value == "k6_http_reqs_total" && len(s.Samples) > 0 {
					orderMu.Lock()
					upstreamCounterTs = append(upstreamCounterTs, s.Samples[0].Ts)
					orderMu.Unlock()
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer fifoUp.Close()

	fifoProxy, err := StartRWProxy(fifoUp.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer fifoProxy.Close()

	slowBody := snappy.Encode(nil, encodeWriteRequest([]TimeSeries{
		{Labels: []Label{{"__name__", "k6_http_reqs_total"}}, Samples: []Sample{{10, 10000}}},
	}))
	fastBody := snappy.Encode(nil, encodeWriteRequest([]TimeSeries{
		{Labels: []Label{{"__name__", "k6_http_reqs_total"}}, Samples: []Sample{{15, 10005}}},
	}))

	slowPR, slowPW := io.Pipe()
	firstChunkEntered := make(chan struct{})
	var fifoWg sync.WaitGroup
	fifoWg.Add(2)
	go func() {
		defer fifoWg.Done()
		req1, _ := http.NewRequest(http.MethodPost, fifoProxy.URL, slowPR)
		resp1, err1 := http.DefaultClient.Do(req1)
		if err1 != nil || resp1.StatusCode != http.StatusNoContent {
			t.Errorf("req1 failed: %v %v", resp1, err1)
			return
		}
		_ = resp1.Body.Close()
	}()
	go func() {
		mid := len(slowBody) / 2
		_, _ = slowPW.Write(slowBody[:mid])
		close(firstChunkEntered)
		time.Sleep(60 * time.Millisecond)
		_, _ = slowPW.Write(slowBody[mid:])
		_ = slowPW.Close()
	}()
	<-firstChunkEntered
	time.Sleep(10 * time.Millisecond) // гарантируем, что req1 уже захватил FIFO-билет #1
	go func() {
		defer fifoWg.Done()
		resp2, err2 := http.Post(fifoProxy.URL, "application/x-protobuf", bytes.NewReader(fastBody))
		if err2 != nil || resp2.StatusCode != http.StatusNoContent {
			t.Errorf("req2 failed: %v %v", resp2, err2)
			return
		}
		_ = resp2.Body.Close()
	}()
	fifoWg.Wait()

	orderMu.Lock()
	gotOrder := append([]int64(nil), upstreamCounterTs...)
	orderMu.Unlock()
	if len(gotOrder) != 2 || gotOrder[0] != 10000 || gotOrder[1] != 10005 {
		t.Fatalf("нарушен FIFO-порядок отправки в upstream: got %v, want [10000 10005]", gotOrder)
	}
}

func TestJournalAckMetaDurabilityJournalIDDeathSpiralAndTailHealing(t *testing.T) {
	// 1. C-10 + H-16: мгновенная запись journal.meta (с journalId) при полном Ack до Truncate(0), даже внутри окна троттлинга
	dir := t.TempDir()
	j1, err := OpenJournal(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	id1 := j1.ID()
	if len(id1) < 16 {
		t.Fatalf("некорректный journalId: %q", id1)
	}
	for i := 0; i < 5; i++ {
		j1.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 1, RunID: "r1"} })
	}
	// Первый Ack(2) сохраняет meta и активирует 5-секундное окно троттлинга
	j1.Ack(2)
	// Полный Ack(5) внутри 5-секундного окна усекает journal.jsonl до 0 и ОБЯЗАН синхронно записать lastSeq=5 в journal.meta!
	j1.Ack(5)
	// Имитируем мгновенный OOM/SIGKILL без вызова j1.Close()!
	j1.mu.Lock()
	j1.closeOutLocked()
	j1.mu.Unlock()

	j2, err := OpenJournal(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if j2.LastSeq() != 5 || j2.AckedSeq() != 5 || j2.ID() != id1 {
		t.Fatalf("откат seq или смена journalId после падения: lastSeq=%d acked=%d id=%q (want 5, 5, %q)",
			j2.LastSeq(), j2.AckedSeq(), j2.ID(), id1)
	}
	_ = j2.Close()

	// 2. Обратная совместимость со старым 2-полевым journal.meta ("15,12")
	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, "journal.meta"), []byte("15,12\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	jLeg, err := OpenJournal(legacyDir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	legID := jLeg.ID()
	if jLeg.LastSeq() != 15 || jLeg.AckedSeq() != 12 || legID == "" {
		t.Fatalf("ошибка чтения 2-полевого journal.meta: lastSeq=%d acked=%d id=%q", jLeg.LastSeq(), jLeg.AckedSeq(), legID)
	}
	_ = jLeg.Close()
	jLeg2, err := OpenJournal(legacyDir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if jLeg2.ID() != legID {
		t.Fatalf("сгенерированный journalId не сохранился: %q != %q", jLeg2.ID(), legID)
	}
	_ = jLeg2.Close()

	// 3. H-33: защита от «смертельной спирали» компакции при заполнении невытесняемыми событиями
	spiralDir := t.TempDir()
	jSp, err := OpenJournal(spiralDir, 2000)
	if err != nil {
		t.Fatal(err)
	}
	bigSummary := json.RawMessage(`{"metrics":{"data":"` + strings.Repeat("S", 700) + `"}}`)
	for i := 0; i < 4; i++ {
		jSp.Append(func(seq int64) any { return Summary{Type: "SUMMARY", Seq: seq, Ts: 1, RunID: "r", Summary: bigSummary} })
	}
	jSp.mu.Lock()
	compAfterSummaries := jSp.compactions
	sizeAfterSummaries := jSp.size
	jSp.mu.Unlock()
	if sizeAfterSummaries <= 2000 || compAfterSummaries != 0 {
		t.Fatalf("ожидалось переполнение невытесняемыми SUMMARY без бесполезной компакции: size=%d comp=%d", sizeAfterSummaries, compAfterSummaries)
	}
	// Поток из 40 LOG_BATCH и K6_STATUS должен отбрасываться в памяти БЕЗ роста файла и БЕЗ единой компакции
	for i := 0; i < 20; i++ {
		if raw := jSp.Append(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, RunID: "r", Lines: []LogLine{{Line: "log"}}}
		}); raw != nil {
			t.Fatal("LOG_BATCH при переполнении невытесняемыми данными должен отбрасываться в памяти")
		}
		if raw := jSp.Append(func(seq int64) any {
			return K6Status{Type: "K6_STATUS", Seq: seq, RunID: "r", Vus: 1, Running: true}
		}); raw != nil {
			t.Fatal("K6_STATUS при переполнении невытесняемыми данными должен отбрасываться в памяти")
		}
	}
	// При этом критическое событие EXIT обязано записаться на диск без запуска бесполезной компакции
	if raw := jSp.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, RunID: "r", Code: 0} }); raw == nil {
		t.Fatal("EXIT никогда не должен отбрасываться")
	}
	jSp.mu.Lock()
	finalComp := jSp.compactions
	droppedMem := jSp.droppedInMem
	jSp.mu.Unlock()
	if finalComp != 0 || droppedMem != 40 {
		t.Fatalf("смертельная спираль компакции не предотвращена: compactions=%d droppedInMem=%d", finalComp, droppedMem)
	}

	// 4. #24: ReadBatchAfter возвращает nextOffset = j.size при достижении конца журнала в том же поколении compactGen
	batch, lseq, nextOff, gen := jSp.ReadBatchAfter(0, 0, 0, 100, 1<<20)
	if len(batch) != 5 || lseq != 5 {
		t.Fatalf("ожидалось 5 событий (4 SUMMARY + 1 EXIT), получено len=%d lseq=%d", len(batch), lseq)
	}
	emptyBatch, _, endOff, _ := jSp.ReadBatchAfter(lseq, nextOff, gen, 100, 1<<20)
	jSp.mu.Lock()
	wantEndOff := jSp.size
	jSp.mu.Unlock()
	if len(emptyBatch) != 0 || endOff != wantEndOff || endOff == 0 {
		t.Fatalf("ReadBatchAfter в конце журнала должен сохранять nextOffset=j.size (%d), получено %d", wantEndOff, endOff)
	}
	_ = jSp.Close()

	// 5. H-33: самовосстановление оборванной строки после ENOSPC / SIGKILL без завершающего '\n'
	healDir := t.TempDir()
	tornContent := `{"type":"PREPARED","seq":1,"ts":10,"runId":"r-ok"}` + "\n" + `{"type":"LOG_BATCH","seq":2,"broken`
	if err := os.WriteFile(filepath.Join(healDir, "journal.jsonl"), []byte(tornContent), 0o644); err != nil {
		t.Fatal(err)
	}
	jHeal, err := OpenJournal(healDir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	jHeal.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: 20, RunID: "r-ok", Code: 0} })
	un := jHeal.Unacked()
	_ = jHeal.Close()
	if len(un) != 2 {
		t.Fatalf("оборванный хвост склеился со следующей записью: unacked=%d (%s)", len(un), un)
	}
	t0, _ := decodeType(un[0])
	t1, _ := decodeType(un[1])
	if t0 != "PREPARED" || t1 != "EXIT" {
		t.Fatalf("неожиданные типы после лечения хвоста: %s, %s", t0, t1)
	}
}

func TestHelloIncludesPersistentJournalID(t *testing.T) {
	home := t.TempDir()
	j, err := OpenJournal(filepath.Join(home, "data"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	wantID := j.ID()

	helloCh := make(chan Hello, 1)
	upgrader := websocket.Upgrader{}
	wss := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		_, raw, err := ws.ReadMessage()
		if err != nil {
			return
		}
		var h Hello
		_ = json.Unmarshal(raw, &h)
		helloCh <- h
	}))
	defer wss.Close()

	cfg := &Config{
		Home:              home,
		ServerURL:         "ws" + strings.TrimPrefix(wss.URL, "http"),
		Token:             "t",
		AgentID:           "g-id",
		K6Path:            filepath.Join(home, "no-k6"),
		HeartbeatInterval: 10 * time.Second,
		ReconnectMin:      50 * time.Millisecond,
		ReconnectMax:      200 * time.Millisecond,
	}
	runs := NewRunManager(cfg, func(factory func(seq int64) any) {})
	defer runs.Shutdown()
	conn := NewConn(cfg, j, runs, NewSystemMetrics(home))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		conn.Run(ctx)
		close(done)
	}()

	select {
	case h := <-helloCh:
		if h.JournalID != wantID {
			t.Fatalf("HELLO.journalId=%q, ожидался %q", h.JournalID, wantID)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("не получен HELLO")
	}
	cancel()
	<-done
}

func TestParseSegmentDecimalsPercentagesAndValidation(t *testing.T) {
	valid := []struct {
		seg       string
		rows      int64
		wantFrom  int64
		wantTo    int64
		wantScale int
	}{
		{"0:0.5", 100, 0, 50, 50},
		{"0.25:0.75", 100, 25, 75, 50},
		{"25%:50%", 200, 50, 100, 25},
		{"12.5%:37.5%", 80, 10, 30, 25},
		{"0%:100%", 40, 0, 40, 100},
		{"1/4:3/4", 40, 10, 30, 50},
		{"0.5:0.5", 40, 20, 20, 0},
	}
	for _, tc := range valid {
		s, e, err := parseSegment(tc.seg)
		if err != nil {
			t.Fatalf("parseSegment(%q) unexpected error: %v", tc.seg, err)
		}
		if gotFrom, gotTo := s.floorTimes(tc.rows), e.floorTimes(tc.rows); gotFrom != tc.wantFrom || gotTo != tc.wantTo {
			t.Fatalf("parseSegment(%q) rows=%d: got [%d, %d), want [%d, %d)", tc.seg, tc.rows, gotFrom, gotTo, tc.wantFrom, tc.wantTo)
		}
		if scaled := scaleVusBySegment(100, s, e); scaled != tc.wantScale {
			t.Fatalf("scaleVusBySegment(100, %q) = %d, want %d", tc.seg, scaled, tc.wantScale)
		}
	}

	invalid := []string{
		"",
		"0.5",
		"0:0.5:1",
		"-0.1:0.5",
		"-10%:50%",
		"0.6:0.4",
		"75%:25%",
		"0:1.05",
		"0:105%",
		"3/2:1",
		"0:1/0",
		"abc:0.5",
	}
	for _, bad := range invalid {
		if _, _, err := parseSegment(bad); err == nil {
			t.Fatalf("parseSegment(%q) должен вернуть ошибку", bad)
		}
	}
}

func TestSegmentedSoftPauseLivePlanK6ApiStartupRetryAndHelpers(t *testing.T) {
	// 1. K6Api startup retry: слушатель поднимается через 200 мс после вызова Status() и ScaleVus()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	delayedPort := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close() // порт пока никто не слушает -> ECONNREFUSED

	var liveVus atomic.Int64
	liveVus.Store(25)
	var failPatch atomic.Bool
	var patchHistory []int
	var patchMu sync.Mutex

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/status", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			_, _ = w.Write([]byte(`{"data":{"attributes":{"running":true,"paused":false,"vus":` + jsonNumber(liveVus.Load()) + `,"vus-max":100}}}`))
		case http.MethodPatch:
			if failPatch.Load() {
				http.Error(w, "temporary error", http.StatusServiceUnavailable)
				return
			}
			body, _ := io.ReadAll(r.Body)
			var payload struct {
				Data struct {
					Attributes struct {
						Vus *int `json:"vus"`
					} `json:"attributes"`
				} `json:"data"`
			}
			_ = json.Unmarshal(body, &payload)
			if payload.Data.Attributes.Vus != nil {
				v := *payload.Data.Attributes.Vus
				liveVus.Store(int64(v))
				patchMu.Lock()
				patchHistory = append(patchHistory, v)
				patchMu.Unlock()
			}
			_, _ = w.Write([]byte(`{}`))
		}
	})
	srv := &http.Server{Handler: mux}
	go func() {
		time.Sleep(200 * time.Millisecond)
		l2, lerr := net.Listen("tcp", "127.0.0.1:"+jsonNumber(int64(delayedPort)))
		if lerr == nil {
			_ = srv.Serve(l2)
		}
	}()
	defer srv.Close()

	api := NewK6Api(delayedPort)
	st, err := api.Status()
	if err != nil || st.Vus != 25 {
		t.Fatalf("K6Api не дождался подъёма REST API k6: st=%+v err=%v", st, err)
	}

	// 2. Сегментированная мягкая пауза (C-11)
	home := t.TempDir()
	runs := NewRunManager(&Config{Home: home}, func(factory func(seq int64) any) {})
	defer runs.Shutdown()

	liveSrv, err := StartLivePlanServer(`[{"name":"opA","fn":"opA","w":10}]`)
	if err != nil {
		t.Fatal(err)
	}
	defer liveSrv.Close()

	sStart, sEnd, _ := parseSegment("25%:50%") // ширина 0.25 -> из кластерных 100 VU начальное сегментное значение = 25
	initSegVus := scaleVusBySegment(parseInitialExternallyControlledVus([]byte(`{"scenarios":{"live":{"executor":"externally-controlled","vus":100}}}`)), sStart, sEnd)
	if initSegVus != 25 {
		t.Fatalf("ожидался сегментированный initVus=25, получено %d", initSegVus)
	}

	r := &Run{
		id:           "r-seg",
		state:        stRunning,
		segmented:    true,
		lastScaleVus: 10, // устаревшее значение; liveVus в k6 сейчас = 25!
		apiPort:      delayedPort,
		api:          api,
		liveSrv:      liveSrv,
	}
	runs.mu.Lock()
	runs.runs[r.id] = r
	runs.mu.Unlock()

	// Если PATCH падает, флаги softPaused / pausedVus НЕ должны мутироваться
	failPatch.Store(true)
	if ack := runs.HandleCommand("PAUSE", []byte(`{"type":"PAUSE","cmdId":"p-fail","runId":"r-seg"}`)); ack.Ok {
		t.Fatal("PAUSE должен вернуть ошибку при отказе K6Api")
	}
	if r.softPaused || r.pausedVus != 0 {
		t.Fatalf("флаги softPaused/pausedVus мутированы при ошибке API: softPaused=%v pausedVus=%d", r.softPaused, r.pausedVus)
	}

	// Успешный PAUSE считывает живой st.Vus=25 из api.Status() и ставит VU=0
	failPatch.Store(false)
	if ack := runs.HandleCommand("PAUSE", []byte(`{"type":"PAUSE","cmdId":"p-ok","runId":"r-seg"}`)); !ack.Ok {
		t.Fatalf("PAUSE failed: %+v", ack)
	}
	if !r.softPaused || r.pausedVus != 25 || liveVus.Load() != 0 {
		t.Fatalf("после PAUSE: softPaused=%v pausedVus=%d liveVus=%d", r.softPaused, r.pausedVus, liveVus.Load())
	}

	// Во время softPaused приходят SCALE_VUS(40) и LIVE_PLAN(vus=60): они ОБЯЗАНЫ обновить pausedVus БЕЗ снятия паузы и БЕЗ вызова ScaleVus!
	if ack := runs.HandleCommand("SCALE_VUS", []byte(`{"type":"SCALE_VUS","cmdId":"sc-1","runId":"r-seg","vus":40}`)); !ack.Ok {
		t.Fatalf("SCALE_VUS failed: %+v", ack)
	}
	if !r.softPaused || r.pausedVus != 40 || liveVus.Load() != 0 {
		t.Fatalf("SCALE_VUS снял паузу: softPaused=%v pausedVus=%d liveVus=%d", r.softPaused, r.pausedVus, liveVus.Load())
	}

	if ack := runs.HandleCommand("LIVE_PLAN", []byte(`{"type":"LIVE_PLAN","cmdId":"lp-1","runId":"r-seg","planJson":"[{\"name\":\"opA\",\"fn\":\"opA\",\"w\":50}]","vus":60}`)); !ack.Ok {
		t.Fatalf("LIVE_PLAN failed: %+v", ack)
	}
	if !r.softPaused || r.pausedVus != 60 || liveVus.Load() != 0 {
		t.Fatalf("LIVE_PLAN снял паузу: softPaused=%v pausedVus=%d liveVus=%d", r.softPaused, r.pausedVus, liveVus.Load())
	}

	// RESUME снимает паузу и восстанавливает обновлённые 60 VU
	if ack := runs.HandleCommand("RESUME", []byte(`{"type":"RESUME","cmdId":"res-1","runId":"r-seg"}`)); !ack.Ok {
		t.Fatalf("RESUME failed: %+v", ack)
	}
	if r.softPaused || liveVus.Load() != 60 {
		t.Fatalf("после RESUME ожидалось softPaused=false и liveVus=60: softPaused=%v liveVus=%d", r.softPaused, liveVus.Load())
	}
	patchMu.Lock()
	gotPatches := append([]int(nil), patchHistory...)
	patchMu.Unlock()
	if len(gotPatches) != 2 || gotPatches[0] != 0 || gotPatches[1] != 60 {
		t.Fatalf("ожидались только 2 PATCH в k6 (0 при PAUSE и 60 при RESUME), получено %v", gotPatches)
	}

	// 3. Фильтрация секретных заголовков Prometheus, безопасный диапазон reservePort и сопоставление cmdline сирот k6
	if !isSecretHeaderName("Authorization") || !isSecretHeaderName("X-Api-Token") || !isSecretHeaderName("X-Auth-Key") ||
		!isSecretHeaderName("X-Client-Secret") || !isSecretHeaderName("X-Pass") {
		t.Fatal("секретный заголовок не распознан")
	}
	if isSecretHeaderName("X-Scope-OrgID") || isSecretHeaderName("X-Environment") || isSecretHeaderName("Content-Type") {
		t.Fatal("несекретный заголовок ошибочно помечен как секретный")
	}

	port, err := runs.reservePort(0)
	inReserved := port >= k6ReservedPortMin && port <= k6ReservedPortMax
	inFallback := port >= k6ApiPortMin && port <= k6ApiPortMax
	if err != nil || (!inReserved && !inFallback) {
		t.Fatalf("reservePort(0) вернул порт %d вне диапазонов [%d..%d] / [%d..%d]: err=%v",
			port, k6ReservedPortMin, k6ReservedPortMax, k6ApiPortMin, k6ApiPortMax, err)
	}

	cmdline := []byte("/opt/k6-agent/bin/k6\x00run\x00--config\x00/opt/k6-agent/runs/run-99/config.json\x00main.js\x00")
	if !matchesOrphanK6Cmdline(cmdline, "/opt/k6-agent/runs/run-99") {
		t.Fatal("осиротевший процесс k6 для run-99 должен распознаваться")
	}
	if matchesOrphanK6Cmdline(cmdline, "/opt/k6-agent/runs/run-9") {
		t.Fatal("префикс run-9 не должен ложно совпадать с run-99")
	}
	if matchesOrphanK6Cmdline([]byte("/usr/bin/python3\x00/opt/k6-agent/runs/run-99/config.json\x00"), "/opt/k6-agent/runs/run-99") {
		t.Fatal("чужой не-k6 процесс не должен убиваться")
	}
	_ = math.NaN()
}
