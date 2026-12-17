package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/golang/snappy"
	"github.com/gorilla/websocket"
)

func TestSavePermanentNeverTruncatesOnError(t *testing.T) {
	t.Run("scanner_error_preserves_existing_properties", func(t *testing.T) {
		home := t.TempDir()
		propsPath := filepath.Join(home, "agent.properties")
		hugeComment := "# " + strings.Repeat("x", 70*1024) // > bufio.MaxScanTokenSize (64KB) -> scanner.Err() != nil
		orig := strings.Join([]string{
			"agent.server-url=ws://prod.example:8080/agent/ws",
			"agent.agent-id=gen-prod-01",
			"agent.token=bootstrap-token",
			hugeComment,
		}, "\n") + "\n"
		if err := os.WriteFile(propsPath, []byte(orig), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg := &Config{Home: home, ServerURL: "ws://prod.example:8080/agent/ws", AgentID: "gen-prod-01", Token: "bootstrap-token"}
		if err := cfg.SavePermanent("perm-token"); err == nil {
			t.Fatal("ожидалась ошибка при переполнении буфера сканера")
		}
		if cfg.CurrentToken() != "bootstrap-token" {
			t.Fatalf("токен в памяти изменился при ошибке записи: %q", cfg.CurrentToken())
		}
		after, err := os.ReadFile(propsPath)
		if err != nil {
			t.Fatal(err)
		}
		if string(after) != orig {
			t.Fatalf("agent.properties был повреждён/усечён (len %d != %d)", len(after), len(orig))
		}
	})

	t.Run("open_non_enoent_error_returns_error", func(t *testing.T) {
		home := t.TempDir()
		propsPath := filepath.Join(home, "agent.properties")
		// Каталог на месте agent.properties вызывает ошибку Open (Windows) или чтения (Linux), не равную ErrNotExist
		if err := os.Mkdir(propsPath, 0o755); err != nil {
			t.Fatal(err)
		}
		cfg := &Config{Home: home, Token: "one-time"}
		if err := cfg.SavePermanent("perm-token"); err == nil {
			t.Fatal("ожидалась ошибка, когда agent.properties является каталогом")
		}
		if cfg.CurrentToken() != "one-time" {
			t.Fatalf("токен в памяти не должен меняться: %q", cfg.CurrentToken())
		}
	})

	t.Run("missing_file_creates_cleanly", func(t *testing.T) {
		home := filepath.Join(t.TempDir(), "nested")
		cfg := &Config{Home: home, Token: "one-time"}
		if err := cfg.SavePermanent("perm-ok"); err != nil {
			t.Fatalf("SavePermanent при отсутствии файла должен создавать его: %v", err)
		}
		b, err := os.ReadFile(filepath.Join(home, "agent.properties"))
		if err != nil {
			t.Fatal(err)
		}
		wantProps := "agent.token=perm-ok\nagent.token.permanent=true"
		if strings.TrimSpace(string(b)) != wantProps || cfg.CurrentToken() != "perm-ok" {
			t.Fatalf("неожиданное содержимое %q / токен %q", string(b), cfg.CurrentToken())
		}
	})
}

func TestJournalStreamingCompactionAndNextSeqRecovery(t *testing.T) {
	dir := t.TempDir()
	j, err := OpenJournal(dir, 1200)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Append НЕ должен создавать/fsync'ать journal.meta на каждое событие
	for i := 0; i < 4; i++ {
		j.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 1, RunID: "run-a"} })
	}
	j.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: 2, RunID: "run-b", Code: 0} })

	if _, err := os.Stat(filepath.Join(dir, "journal.meta")); !os.IsNotExist(err) {
		t.Fatalf("journal.meta не должен записываться на обычный Append: err=%v", err)
	}
	if !j.HasUnackedForRun("run-a") || !j.HasUnackedForRun("run-b") || j.HasUnackedForRun("run-other") {
		t.Fatal("неверный результат HasUnackedForRun")
	}

	// 2. Имитация аварийного падения без Close() (только закрываем дескриптор ОС без записи meta)
	j.mu.Lock()
	j.closeOutLocked()
	j.mu.Unlock()

	j2, err := OpenJournal(dir, 1200)
	if err != nil {
		t.Fatal(err)
	}
	if j2.LastSeq() != 5 {
		t.Fatalf("ожидалось восстановление lastSeq=5 из journal.jsonl, получено %d", j2.LastSeq())
	}
	raw := j2.Append(func(seq int64) any { return Status{Type: "STATUS", Seq: seq, Ts: 3, RunID: "run-b", State: stRunning} })
	if !strings.Contains(string(raw), `"seq":6`) {
		t.Fatalf("ожидался seq=6: %s", raw)
	}

	// 3. Полный ACK удаляет journal.jsonl и сохраняет journal.meta; рестарт на пустом журнале не откатывает seq
	j2.Ack(6)
	if j2.HasUnackedForRun("run-a") || j2.HasUnackedForRun("run-b") {
		t.Fatal("после полного ACK не должно быть неподтверждённых событий")
	}
	_ = j2.Close()

	j3, err := OpenJournal(dir, 900)
	if err != nil {
		t.Fatal(err)
	}
	if j3.LastSeq() != 6 || j3.AckedSeq() != 6 {
		t.Fatalf("после полного ACK и рестарта seq=%d acked=%d", j3.LastSeq(), j3.AckedSeq())
	}

	// 4. Потоковая компакция при переполнении: сначала вытесняются LOG_BATCH, затем K6_STATUS, а EXIT остаётся;
	// даже если старшие seq были вытеснены, lastSeq сохраняется через journal.meta
	j3.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: 10, RunID: "run-keep", Code: 0} }) // seq 7
	for i := 0; i < 8; i++ {
		j3.Append(func(seq int64) any {
			return K6Status{Type: "K6_STATUS", Seq: seq, Ts: 11, RunID: "run-keep", Vus: 5, Status: "running", Running: true}
		})
	}
	for i := 0; i < 12; i++ {
		j3.Append(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: 12, RunID: "run-keep",
				Lines: []LogLine{{Ts: 12, Stream: "stdout", Line: strings.Repeat("L", 120)}}}
		})
	}
	wantLastSeq := j3.LastSeq()
	j3.mu.Lock()
	j3.closeOutLocked()
	j3.mu.Unlock()

	j4, err := OpenJournal(dir, 900)
	if err != nil {
		t.Fatal(err)
	}
	defer j4.Close()
	if j4.LastSeq() != wantLastSeq {
		t.Fatalf("lastSeq откатился после вытеснения старших LOG_BATCH: got %d, want %d", j4.LastSeq(), wantLastSeq)
	}
	unacked := j4.Unacked()
	hasExit := false
	hasStatus := false
	logCount := 0
	for _, u := range unacked {
		var hdr journalHeader
		_ = json.Unmarshal(u, &hdr)
		switch hdr.Type {
		case "LOG_BATCH":
			logCount++
			if hdr.Seq != wantLastSeq {
				t.Fatalf("старый LOG_BATCH seq=%d должен был быть вытеснен при переполнении (wantLastSeq=%d): %s", hdr.Seq, wantLastSeq, u)
			}
		case "K6_STATUS":
			hasStatus = true
		case "EXIT":
			hasExit = true
		}
	}
	if !hasExit || !hasStatus || logCount > 1 {
		t.Fatalf("некорректный результат вытеснения с гистерезисом: hasExit=%v hasStatus=%v logCount=%d", hasExit, hasStatus, logCount)
	}
}

func TestPumpBoundedLineReading(t *testing.T) {
	// Проверка граничного усечения UTF-8 на малом лимите
	cyr := "ПриветМирСтрокаЛога\nsecond\n"
	rdSmall := bufio.NewReaderSize(strings.NewReader(cyr), 16)
	l1, ok1, err1 := readBoundedLine(rdSmall, 11) // 11 байт попадает внутрь 2-байтовой кириллической руны
	if !ok1 || err1 != nil || !utf8.ValidString(l1) || !strings.HasSuffix(l1, "…") {
		t.Fatalf("некорректное усечение UTF-8: ok=%v err=%v valid=%v line=%q", ok1, err1, utf8.ValidString(l1), l1)
	}
	l2, ok2, _ := readBoundedLine(rdSmall, 11)
	if !ok2 || l2 != "second" {
		t.Fatalf("следующая строка после усечения сбилась: ok=%v line=%q", ok2, l2)
	}

	// Проверка pump на огромной однострочной выдаче (> 1 МБ, имитация --http-debug=full)
	var batches []LogBatch
	var mu sync.Mutex
	batcher := NewLogBatcher("run-log", 1000, NewMasker([]string{"TOPSECRET"}), func(factory func(seq int64) any) {
		mu.Lock()
		batches = append(batches, factory(1).(LogBatch))
		mu.Unlock()
	})

	pr, pw := io.Pipe()
	var wg sync.WaitGroup
	wg.Add(1)
	go pump(&wg, batcher, pr, "stdout")

	hugeChunk := bytes.Repeat([]byte("A"), 256*1024)
	_, _ = pw.Write([]byte("first TOPSECRET line\n"))
	for i := 0; i < 6; i++ { // 1.5 МБ в одной строке без '\n'
		_, _ = pw.Write(hugeChunk)
	}
	_, _ = pw.Write([]byte("\nfinal line after huge\n"))
	_ = pw.Close()

	wg.Wait()
	batcher.Close()

	var lines []string
	mu.Lock()
	for _, b := range batches {
		for _, ln := range b.Lines {
			lines = append(lines, ln.Line)
		}
	}
	mu.Unlock()

	if len(lines) != 3 {
		t.Fatalf("ожидалось 3 строки лога, получено %d", len(lines))
	}
	if lines[0] != "first ****** line" {
		t.Fatalf("первая строка: %q", lines[0])
	}
	if !strings.HasSuffix(lines[1], "…") || len([]rune(lines[1])) > 8001 {
		t.Fatalf("огромная строка не усечена корректно: runes=%d", len([]rune(lines[1])))
	}
	if lines[2] != "final line after huge" {
		t.Fatalf("хвост огромной строки не дренирован до '\\n': третья строка = %q", lines[2])
	}
}

func TestConnNonBlockingReadLoopAndCmdDedup(t *testing.T) {
	home := t.TempDir()
	j, err := OpenJournal(filepath.Join(home, "data"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	// Мок REST API k6 с искусственной задержкой 250 мс на PATCH (PAUSE), чтобы проверить, что readLoop не блокируется
	var patchCalls atomic.Int32
	var failNextPause atomic.Bool
	k6srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch {
			n := patchCalls.Add(1)
			if failNextPause.Load() {
				http.Error(w, "transient busy", http.StatusServiceUnavailable)
				return
			}
			if n == 1 {
				time.Sleep(250 * time.Millisecond)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer k6srv.Close()
	var k6Port int
	_, _ = strings.CutPrefix(k6srv.URL, "http://127.0.0.1:")
	if parts := strings.Split(k6srv.URL, ":"); len(parts) == 3 {
		for _, ch := range parts[2] {
			k6Port = k6Port*10 + int(ch-'0')
		}
	}

	cfg := &Config{
		Home:              home,
		Token:             "tok",
		AgentID:           "g1",
		K6Path:            filepath.Join(home, "missing-k6"),
		HeartbeatInterval: 30 * time.Second,
		ReconnectMin:      50 * time.Millisecond,
		ReconnectMax:      200 * time.Millisecond,
	}
	var conn *Conn
	runs := NewRunManager(cfg, func(factory func(seq int64) any) {
		if conn != nil {
			conn.Emit(factory)
		}
	})
	defer runs.Shutdown()

	// Регистрируем активный run в состоянии RUNNING, подключённый к нашему медленному мок-API k6
	runs.mu.Lock()
	runs.runs["r1"] = &Run{
		id:      "r1",
		state:   stRunning,
		apiPort: k6Port,
		api:     &K6Api{base: k6srv.URL, http: k6HTTPClient},
	}
	runs.mu.Unlock()

	upgrader := websocket.Upgrader{}
	pongCh := make(chan Pong, 4)
	cmdAckCh := make(chan CmdAck, 16)
	serverConnected := make(chan *websocket.Conn, 1)

	wss := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		// Сначала читаем HELLO
		_, helloRaw, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if typ, _ := decodeType(helloRaw); typ != "HELLO" {
			t.Errorf("первым сообщением ожидался HELLO, пришло %s", helloRaw)
			return
		}
		serverConnected <- ws
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				return
			}
			typ, _ := decodeType(msg)
			switch typ {
			case "PONG":
				var p Pong
				_ = json.Unmarshal(msg, &p)
				pongCh <- p
			case "CMD_ACK":
				var a CmdAck
				_ = json.Unmarshal(msg, &a)
				cmdAckCh <- a
			}
		}
	}))
	defer wss.Close()

	cfg.ServerURL = "ws" + strings.TrimPrefix(wss.URL, "http")
	conn = NewConn(cfg, j, runs, NewSystemMetrics(home))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneRun := make(chan struct{})
	go func() {
		conn.Run(ctx)
		close(doneRun)
	}()

	var srvWS *websocket.Conn
	select {
	case srvWS = <-serverConnected:
	case <-time.After(3 * time.Second):
		t.Fatal("агент не подключился к тестовому WS-серверу")
	}

	// 1. Отправляем медленную команду PAUSE (250 мс) и СРАЗУ за ней PING: PONG должен вернуться задолго до завершения PAUSE!
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"PAUSE","cmdId":"slow-1","runId":"r1"}`))
	pingSent := time.Now()
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"PING","pingId":"p1","t1":1000}`))

	select {
	case p := <-pongCh:
		rtt := time.Since(pingSent)
		if p.PingID != "p1" || rtt > 150*time.Millisecond {
			t.Fatalf("PING был заблокирован медленной командой: rtt=%v pong=%+v", rtt, p)
		}
	case <-time.After(150 * time.Millisecond):
		t.Fatal("PONG не пришёл вовремя: readLoop заблокирован командой PAUSE")
	}

	// Дожидаемся CMD_ACK от slow-1
	select {
	case a := <-cmdAckCh:
		if a.CmdID != "slow-1" || !a.Ok {
			t.Fatalf("неожиданный CMD_ACK: %+v", a)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("не дождались CMD_ACK для slow-1")
	}

	// 2. Пустой cmdId == "" НЕ должен дедуплицироваться и блокировать последующие команды с пустым cmdId
	beforeEmpty := patchCalls.Load()
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"RESUME","cmdId":"","runId":"r1"}`))
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"RESUME","cmdId":"","runId":"r1"}`))
	for i := 0; i < 2; i++ {
		select {
		case a := <-cmdAckCh:
			if !a.Ok {
				t.Fatalf("команда с пустым cmdId отклонена: %+v", a)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("таймаут CMD_ACK для пустого cmdId")
		}
	}
	if got := patchCalls.Load() - beforeEmpty; got != 2 {
		t.Fatalf("обе команды с пустым cmdId должны исполниться, вызовов=%d", got)
	}

	// 3. Временная ошибка (!ack.Ok) НЕ должна отравлять recSet: повтор с тем же cmdId должен выполниться, а третий вызов - дедуплицироваться
	failNextPause.Store(true)
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"PAUSE","cmdId":"retry-cmd","runId":"r1"}`))
	if a := <-cmdAckCh; a.Ok {
		t.Fatal("ожидался неуспешный CMD_ACK при временной ошибке API")
	}
	failNextPause.Store(false)
	callsBeforeRetry := patchCalls.Load()
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"PAUSE","cmdId":"retry-cmd","runId":"r1"}`))
	if a := <-cmdAckCh; !a.Ok {
		t.Fatalf("повтор после временной ошибки должен пройти успешно: %+v", a)
	}
	_ = srvWS.WriteMessage(websocket.TextMessage, []byte(`{"type":"PAUSE","cmdId":"retry-cmd","runId":"r1"}`))
	if a := <-cmdAckCh; !a.Ok {
		t.Fatalf("повторная доставка успешного cmdId должна вернуть ok: %+v", a)
	}
	if got := patchCalls.Load() - callsBeforeRetry; got != 1 {
		t.Fatalf("после успешного исполнения повтор с тем же cmdId не должен вызывать API повторно: вызовов=%d", got)
	}

	cancel()
	<-doneRun
}

func TestScheduleCleanupWaitsForAckAndMonotonicCountersAndNativeProxy(t *testing.T) {
	t.Run("scheduleCleanup_keeps_run_until_journal_acked", func(t *testing.T) {
		home := t.TempDir()
		j, err := OpenJournal(filepath.Join(home, "data"), 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		defer j.Close()

		runs := NewRunManager(&Config{Home: home}, func(factory func(seq int64) any) {
			j.Append(factory)
		})
		defer runs.Shutdown()
		runs.SetJournal(j)
		runs.cleanupDelay = 15 * time.Millisecond
		runs.cleanupRetryDelay = 15 * time.Millisecond

		code := 0
		runDir := filepath.Join(home, "runs", "r-exit")
		_ = os.MkdirAll(runDir, 0o755)
		r := &Run{id: "r-exit", dir: runDir, state: stExited, exitCode: &code}
		runs.mu.Lock()
		runs.runs[r.id] = r
		runs.mu.Unlock()

		j.Append(func(seq int64) any {
			return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 0}
		})
		runs.scheduleCleanup(r)

		time.Sleep(60 * time.Millisecond)
		if len(runs.AgentRuns()) != 1 || runs.AgentRuns()[0].RunID != "r-exit" {
			t.Fatalf("run был удалён из m.runs до подтверждения EXIT в журнале: %+v", runs.AgentRuns())
		}

		j.Ack(j.LastSeq())
		deadline := time.Now().Add(500 * time.Millisecond)
		for time.Now().Before(deadline) && len(runs.AgentRuns()) > 0 {
			time.Sleep(10 * time.Millisecond)
		}
		if len(runs.AgentRuns()) != 0 {
			t.Fatalf("run должен удаляться из m.runs после ACK всех его событий: %+v", runs.AgentRuns())
		}
	})

	t.Run("k6api_reusable_client_and_monotonic_counter", func(t *testing.T) {
		a1 := NewK6Api(6501)
		a2 := NewK6Api(6502)
		if a1.http != a2.http || a1.http.Timeout != 2*time.Second {
			t.Fatalf("K6Api должен переиспользовать единый http.Client с таймаутом 2s: %+v", a1.http)
		}
		tr, ok := a1.http.Transport.(*http.Transport)
		if !ok || tr.MaxIdleConnsPerHost != 8 {
			t.Fatalf("ожидался MaxIdleConnsPerHost=8, получено %+v", a1.http.Transport)
		}

		var failMetric atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if failMetric.Load() {
				http.Error(w, "shutting down", http.StatusInternalServerError)
				return
			}
			_, _ = w.Write([]byte(`{"data":{"attributes":{"sample":{"count":42}}}}`))
		}))
		defer srv.Close()
		api := &K6Api{base: srv.URL, http: k6HTTPClient}
		var lastIt int64
		if v, err := api.Counter("iterations"); err == nil && v >= lastIt {
			lastIt = v
		}
		if lastIt != 42 {
			t.Fatalf("ожидалось 42, получено %d", lastIt)
		}
		failMetric.Store(true)
		if v, err := api.Counter("iterations"); err == nil && v >= lastIt {
			lastIt = v
		} else if err == nil {
			t.Fatal("ожидалась ошибка при HTTP 500")
		}
		if lastIt != 42 {
			t.Fatalf("счётчик не должен сбрасываться в 0 при ошибке: %d", lastIt)
		}
	})

	t.Run("rwproxy_native_mode_filters_allowlist_and_preserves_native_histograms", func(t *testing.T) {
		var gotBody []byte
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			gotBody, _ = snappy.Decode(nil, raw)
			w.WriteHeader(http.StatusNoContent)
		}))
		defer up.Close()

		proxy, err := StartRWProxy(up.URL+"/api/v1/write", nil, "k6_iteration_duration_seconds")
		if err != nil {
			t.Fatal(err)
		}
		defer proxy.Close()
		proxy.SetClassic(false)
		proxy.SetAllow([]string{"k6_iteration_duration_seconds", "k6_iterations_total"})

		h := nativeFromValues([]float64{0.05, 0.1, 0.2}, 3)
		payload := encodeNative([]Label{{"__name__", "k6_iteration_duration_seconds"}, {"test_run_id", "9"}}, h)
		payload = append(payload, encodeNative([]Label{{"__name__", "k6_http_req_blocked_seconds"}, {"test_run_id", "9"}}, h)...)
		payload = append(payload, encodeWriteRequest([]TimeSeries{
			{Labels: []Label{{"__name__", "k6_iterations_total"}, {"test_run_id", "9"}}, Samples: []Sample{{10, 1000}}},
			{Labels: []Label{{"__name__", "k6_data_sent_total"}, {"test_run_id", "9"}}, Samples: []Sample{{999, 1000}}},
		})...)

		resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(snappy.Encode(nil, payload)))
		if err != nil || resp.StatusCode != http.StatusNoContent {
			t.Fatalf("ответ прокси: %v %v", resp, err)
		}
		if proxy.Converted.Load() != 0 || proxy.Forwarded.Load() != 1 {
			t.Fatalf("в NATIVE-режиме гистограммы не должны конвертироваться в classic: conv=%d fwd=%d",
				proxy.Converted.Load(), proxy.Forwarded.Load())
		}
		series, err := parseWriteRequest(gotBody)
		if err != nil {
			t.Fatal(err)
		}
		if len(series) != 2 {
			t.Fatalf("ожидалось ровно 2 отфильтрованные серии (1 native histogram + 1 counter), получено %d: %+v", len(series), series)
		}
		var sawNativeHist, sawCounter bool
		for _, s := range series {
			name := ""
			for _, l := range s.Labels {
				if l.Name == "__name__" {
					name = l.Value
				}
			}
			switch name {
			case "k6_iteration_duration_seconds":
				if len(s.Histograms) != 1 || s.Histograms[0].Count != 3 {
					t.Fatalf("native histogram повреждена при пересылке: %+v", s)
				}
				sawNativeHist = true
			case "k6_iterations_total":
				if len(s.Samples) != 1 || s.Samples[0].Value != 10 {
					t.Fatalf("счётчик повреждён: %+v", s)
				}
				sawCounter = true
			default:
				t.Fatalf("пропущена лишняя метрика вне allowlist: %s", name)
			}
		}
		if !sawNativeHist || !sawCounter {
			t.Fatalf("не получены ожидаемые метрики: hist=%v counter=%v", sawNativeHist, sawCounter)
		}

		// Проверим также withProxyEnv в NATIVE и CLASSIC режимах
		baseEnv := map[string]string{
			"K6_PROMETHEUS_RW_SERVER_URL":                "http://prom/write",
			"K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM": "false",
			"K6_PROMETHEUS_RW_HEADERS_Authorization":     "Bearer s",
		}
		nativeEnv := withProxyEnv(baseEnv, proxy.URL, false)
		if nativeEnv["K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM"] != "false" || nativeEnv["K6_PROMETHEUS_RW_HEADERS_Authorization"] != "" {
			t.Fatalf("withProxyEnv в NATIVE-режиме не должен принудительно менять TREND_AS_NATIVE_HISTOGRAM: %v", nativeEnv)
		}
		classicEnv := withProxyEnv(baseEnv, proxy.URL, true)
		if classicEnv["K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM"] != "true" {
			t.Fatalf("withProxyEnv в CLASSIC-режиме должен включать TREND_AS_NATIVE_HISTOGRAM=true: %v", classicEnv)
		}
	})

	t.Run("cmd_wait_does_not_deadlock_on_inherited_pipes", func(t *testing.T) {
		// Проверяем, что запуск через os.Pipe() (как в launch/awaitExit) не зависает на cmd.Wait(),
		// даже если дочерний процесс породил фонового потомка, унаследовавшего stdout/stderr.
		outR, outW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer outR.Close()
		var cmd *exec.Cmd
		if isWindows() {
			cmd = exec.Command("powershell", "-NoProfile", "-Command", "Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 2' -WindowStyle Hidden; Write-Output 'parent-done'")
		} else {
			cmd = exec.Command("sh", "-c", "sleep 2 >/dev/null 2>&1 & echo parent-done")
		}
		configureCmd(cmd)
		cmd.Stdout = outW
		cmd.Stderr = outW
		if err := cmd.Start(); err != nil {
			_ = outW.Close()
			t.Skipf("не удалось запустить тестовую оболочку: %v", err)
		}
		_ = outW.Close()

		waitDone := make(chan error, 1)
		go func() { waitDone <- cmd.Wait() }()
		select {
		case <-waitDone:
		case <-time.After(1500 * time.Millisecond):
			_ = killProcessGroup(cmd)
			t.Fatal("cmd.Wait() завис на унаследованном дескрипторе пайпа")
		}
		_ = killProcessGroup(cmd)
	})
}

func TestParseK6VersionOutput(t *testing.T) {
	plain := parseK6VersionOutput("k6 v1.7.1 (commit/abc1234, go1.25.0, linux/amd64)\n")
	if plain == nil || *plain != "1.7.1" {
		t.Fatalf("ожидалась версия 1.7.1, получено %v", plain)
	}

	xk6Out := "k6 v1.7.1 (commit/abc1234, go1.25.0, linux/amd64)\nExtensions:\n  github.com/mostafa/xk6-kafka v1.3.0, k6/x/kafka [js]\n"
	ext := parseK6VersionOutput(xk6Out)
	if ext == nil || *ext != "1.7.1-ext" {
		t.Fatalf("ожидалась версия 1.7.1-ext для xk6, получено %v", ext)
	}

	xk6BinOut := "xk6-linux-amd64 v1.7.1 (go1.26.2, linux/amd64)\nExtensions:\n  github.com/mostafa/xk6-kafka v1.3.0, k6/x/kafka [js]\n"
	ext2 := parseK6VersionOutput(xk6BinOut)
	if ext2 == nil || *ext2 != "1.7.1-ext" {
		t.Fatalf("ожидалась версия 1.7.1-ext для xk6-linux-amd64, получено %v", ext2)
	}
}
