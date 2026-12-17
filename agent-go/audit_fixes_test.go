package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang/snappy"
	"github.com/gorilla/websocket"
)

func TestPermanentTokenNotOverwrittenByCLIBootstrapToken(t *testing.T) {
	home := t.TempDir()
	// Первый старт с одноразовым bootstrap-токеном из CLI
	cfg1, err := loadConfig([]string{
		"--agent.home=" + home,
		"--agent.server-url=ws://admin:8080/agent/ws",
		"--agent.agent-id=gen-1",
		"--agent.token=bootstrap-one-time",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg1.CurrentToken() != "bootstrap-one-time" {
		t.Fatalf("ожидался bootstrap-one-time, получено %q", cfg1.CurrentToken())
	}

	// Сервер выдал постоянный токен
	if err := cfg1.SavePermanent("permanent-secret-token"); err != nil {
		t.Fatal(err)
	}

	// Рестарт агента с тем же самым CLI-флагом --agent.token=bootstrap-one-time (как в systemd ExecStart)
	cfg2, err := loadConfig([]string{
		"--agent.home=" + home,
		"--agent.server-url=ws://admin:8080/agent/ws",
		"--agent.agent-id=gen-1",
		"--agent.token=bootstrap-one-time",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg2.CurrentToken() != "permanent-secret-token" {
		t.Fatalf("CLI bootstrap-токен перезаписал постоянный токен: got %q, want permanent-secret-token", cfg2.CurrentToken())
	}

	// Если в agent.properties маркер agent.token.permanent НЕ установлен, CLI по-прежнему имеет приоритет
	homeNonPerm := t.TempDir()
	if err := os.WriteFile(filepath.Join(homeNonPerm, "agent.properties"), []byte("agent.token=old-bootstrap\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg3, err := loadConfig([]string{"--agent.home=" + homeNonPerm, "--agent.token=new-bootstrap"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg3.CurrentToken() != "new-bootstrap" {
		t.Fatalf("без agent.token.permanent=true CLI-токен должен применяться: got %q", cfg3.CurrentToken())
	}
}

func TestRWProxyOutOfOrderDuplicatesTTLEvictionAndSerializedUpstream(t *testing.T) {
	p := newRWProxyState(nil, nil)

	mkSeries := func(urlLabel string, vals []float64, ts int64) []TimeSeries {
		h := nativeFromValues(vals, 3)
		h.Ts = ts
		s, err := parseWriteRequest(encodeNative([]Label{
			{"__name__", "k6_http_req_duration_seconds"},
			{"expected_response", "true"},
			{"name", urlLabel},
			{"scenario", "api"},
			{"test_run_id", "42"},
		}, h))
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	getCount := func(series []TimeSeries) float64 {
		for _, s := range series {
			for _, l := range s.Labels {
				if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" {
					return s.Samples[0].Value
				}
			}
		}
		return -1
	}

	// 1. Точка t=10000 с Count=4
	out1, conv1 := p.convertClassicAggregated(mkSeries("https://a/1", []float64{0.05, 0.06, 0.07, 0.08}, 10000))
	if conv1 != 1 || getCount(out1) != 4 {
		t.Fatalf("push 1: conv=%d count=%v", conv1, getCount(out1))
	}

	// 2. Дубль ретрая (t=10000, Count=4) должен отбрасываться
	outDup, convDup := p.convertClassicAggregated(mkSeries("https://a/1", []float64{0.05, 0.06, 0.07, 0.08}, 10000))
	if convDup != 0 || len(outDup) != 0 {
		t.Fatalf("дубль ретрая не отброшен: conv=%d len=%d", convDup, len(outDup))
	}

	// 3. Запоздавшая out-of-order точка (t=5000 < 10000, Count=2 < 4) НЕ должна вызывать ложный сброс счётчика (+2)
	outOOO, convOOO := p.convertClassicAggregated(mkSeries("https://a/1", []float64{0.05, 0.06}, 5000))
	if convOOO != 0 || len(outOOO) != 0 {
		t.Fatalf("out-of-order точка не отброшена: conv=%d len=%d", convOOO, len(outOOO))
	}

	// Следующая нормальная точка (t=15000, Count=5 -> дельта +1, итого 5, а не 4+2+3=9!)
	outNext, convNext := p.convertClassicAggregated(mkSeries("https://a/1", []float64{0.05, 0.06, 0.07, 0.08, 0.09}, 15000))
	if convNext != 1 || getCount(outNext) != 5 {
		t.Fatalf("ожидался кумулятивный count=5 без ложного сброса, получено conv=%d count=%v", convNext, getCount(outNext))
	}

	// 4. Серии старше 3 минут НЕ удаляются по TTL (исключено задвоение кумулятивных гистограмм C-8);
	// аварийное вытеснение старейших срабатывает только при превышении потолка maxRawPrev.
	_, _ = p.convertClassicAggregated(mkSeries("https://rare/status-500", []float64{0.1}, 16000))
	p.mu.Lock()
	if len(p.rawPrev) != 2 {
		p.mu.Unlock()
		t.Fatalf("ожидалось 2 записи в rawPrev, получено %d", len(p.rawPrev))
	}
	for k, st := range p.rawPrev {
		if strings.Contains(k, "rare") {
			st.lastSeen = time.Now().Add(-10 * time.Minute)
		}
	}
	p.mu.Unlock()

	_, _ = p.convertClassicAggregated(mkSeries("https://a/1", []float64{0.05, 0.06, 0.07, 0.08, 0.09, 0.1}, 20000))
	p.mu.Lock()
	remRaw := len(p.rawPrev)
	p.mu.Unlock()
	if remRaw != 2 {
		t.Fatalf("редкая серия не должна вытесняться по 3-минутному TTL: осталось %d", remRaw)
	}

	// 5. Параллельные POST в StartRWProxy сериализуются перед отправкой в upstream (timestamps строго возрастают)
	var upMu sync.Mutex
	var seenTs []int64
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := (http.MaxBytesReader(w, r.Body, 16<<20)).Read(make([]byte, 0))
		_ = raw
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		dec, err := snappy.Decode(nil, buf.Bytes())
		if err != nil {
			t.Errorf("snappy: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		tsList, err := parseWriteRequest(dec)
		if err != nil {
			t.Errorf("proto: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		for _, s := range tsList {
			for _, l := range s.Labels {
				if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" {
					upMu.Lock()
					seenTs = append(seenTs, s.Samples[0].Ts)
					upMu.Unlock()
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer up.Close()

	proxy, err := StartRWProxyWithOpts(up.URL+"/api/v1/write", nil, true, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	if proxy.tr.MaxIdleConnsPerHost != 16 || proxy.srv.ReadHeaderTimeout != 10*time.Second || proxy.srv.ReadTimeout != 0 || proxy.srv.IdleTimeout != 60*time.Second {
		t.Fatalf("неверные параметры транспорта/сервера: tr=%+v srv.ReadHeaderTimeout=%v srv.ReadTimeout=%v", proxy.tr, proxy.srv.ReadHeaderTimeout, proxy.srv.ReadTimeout)
	}

	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			h := nativeFromValues([]float64{0.02, 0.04}, 3)
			h.Ts = 50000
			payload := encodeNative([]Label{
				{"__name__", "k6_http_req_duration_seconds"},
				{"name", "https://u/" + string(rune('a'+id))},
				{"scenario", "sc"},
				{"test_run_id", "77"},
			}, h)
			resp, perr := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(snappy.Encode(nil, payload)))
			if perr != nil || resp.StatusCode != http.StatusNoContent {
				t.Errorf("post %d: %v %v", id, resp, perr)
				return
			}
			_ = resp.Body.Close()
		}(g)
	}
	wg.Wait()

	upMu.Lock()
	defer upMu.Unlock()
	if len(seenTs) != 8 {
		t.Fatalf("ожидалось 8 батчей в upstream, получено %d", len(seenTs))
	}
	for i := 1; i < len(seenTs); i++ {
		if seenTs[i] <= seenTs[i-1] {
			t.Fatalf("нарушен строгий порядок timestamp в upstream при параллельных POST: %v", seenTs)
		}
	}
}

func TestJournalAckKeepsDescriptorOpenNoCompactionThrashingAndHysteresis(t *testing.T) {
	dir := t.TempDir()
	j, err := OpenJournal(dir, 2<<20) // maxBytes = 2 МБ
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	// 1. Полный ACK не удаляет файл и не закрывает дескриптор j.out
	j.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 1, RunID: "r1"} })
	j.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 2, RunID: "r1"} })
	j.Ack(2)

	j.mu.Lock()
	outOpen := j.out != nil
	szAfterFullAck := j.size
	j.mu.Unlock()
	if !outOpen || szAfterFullAck != 0 {
		t.Fatalf("после полного ACK дескриптор должен оставаться открытым и усечённым до 0: open=%v size=%d", outOpen, szAfterFullAck)
	}
	if st, err := os.Stat(filepath.Join(dir, "journal.jsonl")); err != nil || st.Size() != 0 {
		t.Fatalf("journal.jsonl должен существовать с размером 0: st=%+v err=%v", st, err)
	}

	// 2. Отсутствие трэшинга компакции при размере > maxBytes/2 (1.3 МБ > 1 МБ) и мелких поштучных ACK
	payloadLine := strings.Repeat("X", 2000)
	const totalEvents = 650 // ~1.35 МБ
	for i := 0; i < totalEvents; i++ {
		j.Append(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: 10, RunID: "r1", Lines: []LogLine{{Ts: 10, Stream: "stdout", Line: payloadLine}}}
		})
	}
	j.mu.Lock()
	compBefore := j.compactions
	fileSize := j.size
	j.mu.Unlock()
	if fileSize <= 1<<20 {
		t.Fatalf("ожидался размер файла > 1 МБ, получено %d", fileSize)
	}

	// Подтверждаем 260 событий (~540 КБ < 1 МБ minReclaim): компакция НЕ должна запускаться ни разу!
	for s := int64(3); s <= 263; s++ {
		j.Ack(s)
	}
	j.mu.Lock()
	compAfterSmall := j.compactions - compBefore
	j.mu.Unlock()
	if compAfterSmall != 0 {
		t.Fatalf("обнаружен трэшинг компакции на мелких ACK: compactions=%d", compAfterSmall)
	}

	// Подтверждаем до ~1.15 МБ (> 1 МБ и >= 256 событий): должна произойти ровно ОДНА компакция
	for s := int64(264); s <= 560; s++ {
		j.Ack(s)
	}
	j.mu.Lock()
	compAfterReclaim := j.compactions - compBefore
	j.mu.Unlock()
	if compAfterReclaim != 1 {
		t.Fatalf("ожидалась ровно 1 компакция после накопления > 1 МБ подтверждённых данных, получено %d", compAfterReclaim)
	}

	// 3. Гистерезис до 0.75 * maxBytes с вытеснением старейших LOG_BATCH (новые LOG_BATCH сохраняются!)
	dir2 := t.TempDir()
	jHyst, err := OpenJournal(dir2, 4000) // target = 3000 байт
	if err != nil {
		t.Fatal(err)
	}
	defer jHyst.Close()

	jHyst.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: 1, RunID: "r-hyst", Code: 0} })
	for i := 0; i < 25; i++ {
		jHyst.Append(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: int64(i), RunID: "r-hyst",
				Lines: []LogLine{{Ts: int64(i), Stream: "stdout", Line: strings.Repeat("Z", 180)}}}
		})
	}
	un := jHyst.Unacked()
	if len(un) < 5 {
		t.Fatalf("при гистерезисе 0.75*maxBytes свежие LOG_BATCH должны сохраняться, осталось всего %d записей", len(un))
	}
	var firstHeader, lastHeader journalHeader
	_ = json.Unmarshal(un[0], &firstHeader)
	_ = json.Unmarshal(un[len(un)-1], &lastHeader)
	if firstHeader.Type != "EXIT" || lastHeader.Type != "LOG_BATCH" || lastHeader.Seq != jHyst.LastSeq() {
		t.Fatalf("ожидались EXIT в начале и самый свежий LOG_BATCH в конце: first=%+v last=%+v lastSeq=%d", firstHeader, lastHeader, jHyst.LastSeq())
	}
}

func TestConnStreamingReplayFullDuplexNoDeadlock(t *testing.T) {
	home := t.TempDir()
	j, err := OpenJournal(filepath.Join(home, "data"), 16<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	// Предзаполняем журнал 220 событиями (> 3 батчей по 64 записи)
	const prefilled = 220
	for i := 0; i < prefilled; i++ {
		j.Append(func(seq int64) any {
			return LogBatch{
				Type:  "LOG_BATCH",
				Seq:   seq,
				Ts:    int64(i),
				RunID: "replay-run",
				Lines: []LogLine{{Ts: int64(i), Stream: "stdout", Line: strings.Repeat("R", 256)}},
			}
		})
	}

	cfg := &Config{
		Home:              home,
		Token:             "tok",
		AgentID:           "g-replay",
		K6Path:            filepath.Join(home, "no-k6"),
		HeartbeatInterval: 100 * time.Millisecond,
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

	const liveEmitted = 30
	const wantTotal = prefilled + liveEmitted

	upgrader := websocket.Upgrader{}
	allReceived := make(chan []int64, 1)
	pongReceived := make(chan struct{}, 1)
	liveTriggered := make(chan struct{})
	var liveOnce sync.Once

	wss := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()

		_, helloRaw, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if typ, _ := decodeType(helloRaw); typ != "HELLO" {
			t.Errorf("ожидался HELLO, пришло %s", helloRaw)
			return
		}

		var seqs []int64
		for {
			_, msg, rerr := ws.ReadMessage()
			if rerr != nil {
				return
			}
			var hdr struct {
				Type string `json:"type"`
				Seq  int64  `json:"seq"`
			}
			_ = json.Unmarshal(msg, &hdr)
			switch hdr.Type {
			case "PONG":
				select {
				case pongReceived <- struct{}{}:
				default:
				}
			case "LOG_BATCH":
				seqs = append(seqs, hdr.Seq)
				// Имитация сервера: встречный ACK на каждое событие + PING посреди реплея + параллельные Emit на агенте
				_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"ACK","upToSeq":`+jsonNumber(hdr.Seq)+`}`))
				if len(seqs) == 50 {
					_ = ws.WriteMessage(websocket.TextMessage, []byte(`{"type":"PING","pingId":"mid-replay","t1":123}`))
					liveOnce.Do(func() { close(liveTriggered) })
				}
				if len(seqs) == wantTotal {
					allReceived <- seqs
					return
				}
			}
		}
	}))
	defer wss.Close()

	cfg.ServerURL = "ws" + strings.TrimPrefix(wss.URL, "http")
	conn = NewConn(cfg, j, runs, NewSystemMetrics(home))

	go func() {
		<-liveTriggered
		for i := 0; i < liveEmitted; i++ {
			conn.Emit(func(seq int64) any {
				return LogBatch{
					Type:  "LOG_BATCH",
					Seq:   seq,
					Ts:    1000,
					RunID: "replay-run",
					Lines: []LogLine{{Ts: 1000, Stream: "stdout", Line: "live"}},
				}
			})
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		conn.Run(ctx)
		close(done)
	}()

	select {
	case seqs := <-allReceived:
		for i, s := range seqs {
			want := int64(i + 1)
			if s != want {
				t.Fatalf("нарушен порядок seq на позиции %d: got %d, want %d", i, s, want)
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("таймаут потокового реплея (возможен дедлок или потеря событий)")
	}

	select {
	case <-pongReceived:
	case <-time.After(time.Second):
		t.Fatal("PONG во время реплея не получен")
	}

	// Ждём применения асинхронного ACK воркером
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && j.AckedSeq() < wantTotal {
		time.Sleep(10 * time.Millisecond)
	}
	if j.AckedSeq() != wantTotal {
		t.Fatalf("асинхронный ACK не дошёл до конца: got %d, want %d", j.AckedSeq(), wantTotal)
	}

	cancel()
	<-done
}

func jsonNumber(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestK6VersionCachedByModTimeAndSize(t *testing.T) {
	dir := t.TempDir()
	counterFile := filepath.Join(dir, "invocations.txt")
	var k6Bin string
	if isWindows() {
		k6Bin = filepath.Join(dir, "fake-k6.bat")
		body := "@echo off\r\necho x>> \"" + counterFile + "\"\r\necho k6 v1.7.1 (go1.22, windows/amd64)\r\n"
		if err := os.WriteFile(k6Bin, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	} else {
		k6Bin = filepath.Join(dir, "fake-k6.sh")
		body := "#!/bin/sh\necho x >> \"" + counterFile + "\"\necho 'k6 v1.7.1 (go1.22, linux/amd64)'\n"
		if err := os.WriteFile(k6Bin, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	cfg := &Config{Home: dir, K6Path: k6Bin, ReconnectMin: time.Second, ReconnectMax: 2 * time.Second}
	conn := NewConn(cfg, nil, nil, nil)
	defer conn.Close()

	for i := 0; i < 5; i++ {
		v := conn.k6Version(context.Background())
		if v == nil || *v != "1.7.1" {
			t.Fatalf("ожидалась версия 1.7.1, получено %v", v)
		}
	}
	invBytes, err := os.ReadFile(counterFile)
	if err != nil {
		t.Fatal(err)
	}
	if calls := strings.Count(string(invBytes), "x"); calls != 1 {
		t.Fatalf("k6 version должен был вызваться ровно 1 раз при неизменном файле, вызовов=%d", calls)
	}

	// Обновляем бинарь (меняем размер и версию -> xk6 с Extensions)
	var updated string
	if isWindows() {
		updated = "@echo off\r\necho x>> \"" + counterFile + "\"\r\necho k6 v1.8.0\r\necho Extensions:\r\necho   xk6-kafka\r\n"
	} else {
		updated = "#!/bin/sh\necho x >> \"" + counterFile + "\"\necho 'k6 v1.8.0'\necho 'Extensions:'\necho '  xk6-kafka'\n"
	}
	if err := os.WriteFile(k6Bin, []byte(updated), 0o755); err != nil {
		t.Fatal(err)
	}
	v2 := conn.k6Version(context.Background())
	if v2 == nil || *v2 != "1.8.0-ext" {
		t.Fatalf("после изменения размера бинаря кэш должен обновиться до 1.8.0-ext, получено %v", v2)
	}
}

func TestRunManagerPreparedTTLStopEscalationSummaryLimitAndFinalSeq(t *testing.T) {
	t.Run("prepared_ttl_cleans_abandoned_run", func(t *testing.T) {
		home := t.TempDir()
		runs := NewRunManager(&Config{Home: home}, func(factory func(seq int64) any) { _ = factory(1) })
		defer runs.Shutdown()
		runs.preparedTTL = 40 * time.Millisecond

		runDir := filepath.Join(home, "runs", "r-ttl")
		if err := os.MkdirAll(runDir, 0o755); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		r := &Run{id: "r-ttl", dir: runDir, ctx: ctx, cancel: cancel, state: stPrepared}
		r.prepTimer = time.AfterFunc(runs.preparedTTL, func() { runs.expirePrepared(r) })
		runs.mu.Lock()
		runs.runs[r.id] = r
		runs.mu.Unlock()

		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) && len(runs.AgentRuns()) > 0 {
			time.Sleep(10 * time.Millisecond)
		}
		if len(runs.AgentRuns()) != 0 {
			t.Fatalf("зависший PREPARED run не был очищен по TTL: %+v", runs.AgentRuns())
		}
		if _, err := os.Stat(runDir); !os.IsNotExist(err) {
			t.Fatalf("каталог зависшего PREPARED run должен быть удалён: err=%v", err)
		}
	})

	t.Run("stop_escalates_to_kill_when_stuck_in_stopping", func(t *testing.T) {
		home := t.TempDir()
		runs := NewRunManager(&Config{Home: home}, func(factory func(seq int64) any) { _ = factory(1) })
		defer runs.Shutdown()
		runs.stopKillTimeout = 50 * time.Millisecond

		var cmd *exec.Cmd
		if isWindows() {
			cmd = exec.Command("powershell", "-NoProfile", "-Command", "Start-Sleep -Seconds 30")
		} else {
			cmd = exec.Command("sh", "-c", "trap '' INT; sleep 30")
		}
		configureCmd(cmd)
		if err := cmd.Start(); err != nil {
			t.Skipf("не удалось запустить тестовый процесс: %v", err)
		}
		waitCh := make(chan error, 1)
		go func() { waitCh <- cmd.Wait() }()

		r := &Run{id: "r-hang", cmd: cmd, state: stStopping, stopRequested: true}
		runs.armStopEscalation(r, cmd)

		select {
		case <-waitCh:
		case <-time.After(3 * time.Second):
			_ = killProcessGroup(cmd)
			t.Fatal("эскалация SIGKILL через stopKillTimeout не завершила зависший в STOPPING процесс")
		}
	})

	t.Run("summary_bounded_to_3mb_and_o1_final_seq", func(t *testing.T) {
		if maxSummaryBytes != 3<<20 {
			t.Fatalf("maxSummaryBytes = %d, ожидалось 3 МиБ (%d)", maxSummaryBytes, 3<<20)
		}
		dir := t.TempDir()
		okPath := filepath.Join(dir, "ok.json")
		_ = os.WriteFile(okPath, []byte(`{"metrics":{}}`), 0o644)
		b, err := readSummaryBounded(okPath, maxSummaryBytes)
		if err != nil || string(b) != `{"metrics":{}}` {
			t.Fatalf("валидный summary.json отклонён: %v %q", err, b)
		}

		bigPath := filepath.Join(dir, "huge.json")
		f, err := os.Create(bigPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Truncate(maxSummaryBytes + 1024); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		_ = f.Close()
		if _, err := readSummaryBounded(bigPath, maxSummaryBytes); err == nil {
			t.Fatal("summary.json > 3 МБ должен отклоняться без чтения в память")
		}

		j, err := OpenJournal(filepath.Join(dir, "j"), 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		defer j.Close()
		runs := NewRunManager(&Config{Home: dir}, func(factory func(seq int64) any) { j.Append(factory) })
		defer runs.Shutdown()
		r := &Run{id: "r-fin", state: stExited}
		runs.emitFinal(r, func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, RunID: "r-fin", Code: 0} })
		if r.finalSeq != 1 || !runs.hasUnackedEvents(r, j) {
			t.Fatalf("ожидался finalSeq=1 и наличие неподтверждённых событий: finalSeq=%d", r.finalSeq)
		}
		j.Ack(1)
		if runs.hasUnackedEvents(r, j) {
			t.Fatal("после Ack(finalSeq) hasUnackedEvents должен вернуть false за O(1)")
		}
	})
}

func TestSplitDataAndCountRowsHugeLineZeroOOM(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "huge.csv")
	hugeRow1 := "r1," + strings.Repeat("A", 150*1024) // > 2 * 64 КБ буфера ReadSlice
	hugeRow2 := "r2," + strings.Repeat("B", 65536-3)  // ровно граница 64 КБ
	hugeRow3 := "r3," + strings.Repeat("C", 90*1024)  // без завершающего '\n'
	content := "id,payload\n" + hugeRow1 + "\n" + hugeRow2 + "\n" + hugeRow3
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	rows, err := countRows(context.Background(), path, true)
	if err != nil || rows != 3 {
		t.Fatalf("countRows на длинных строках: got %d, err=%v", rows, err)
	}

	// Берём средний сегмент [1/3, 2/3) -> должна остаться только hugeRow2
	s, _ := parseFraction("1/3")
	e, _ := parseFraction("2/3")
	total, from, to, err := splitData(context.Background(), path, s, e, true)
	if err != nil || total != 3 || from != 1 || to != 2 {
		t.Fatalf("splitData: total=%d from=%d to=%d err=%v", total, from, to, err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want := "id,payload\n" + hugeRow2 + "\n"
	if string(got) != want {
		t.Fatalf("результат splitData на длинной строке не совпал: len(got)=%d len(want)=%d", len(got), len(want))
	}
}

func TestParseSockstatIncludesTimeWaitAndRotatingWriter(t *testing.T) {
	sock4 := "sockets: used 350\nTCP: inuse 25 orphan 0 tw 12400 alloc 30 mem 5\nUDP: inuse 4 mem 1\n"
	sock6 := "TCP6: inuse 8 orphan 0\nUDP6: inuse 2\n"
	if got := parseSockstat(sock4, sock6); got != 25+12400+4+8+2 {
		t.Fatalf("parseSockstat: got %d, want %d", got, 25+12400+4+8+2)
	}
	if got := parseSockstat(sock4, "TCP6: inuse 8\n"); got != 25+12400+4+8 {
		t.Fatalf("parseSockstat без UDP6: got %d, want %d", got, 25+12400+4+8)
	}

	// Проверяем потокобезопасную runtime-ротацию лога при превышении лимита
	logPath := filepath.Join(t.TempDir(), "agent.log")
	rw, err := newRotatingWriter(logPath, 1024)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	line := []byte(strings.Repeat("L", 90) + "\n")
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, werr := rw.Write(line); werr != nil {
					t.Errorf("write error: %v", werr)
				}
			}
		}()
	}
	wg.Wait()
	if err := rw.Close(); err != nil {
		t.Fatal(err)
	}
	stCur, err := os.Stat(logPath)
	if err != nil || stCur.Size() > 1024 {
		t.Fatalf("текущий лог превысил лимит 1024 после ротации: st=%+v err=%v", stCur, err)
	}
	stBak, err := os.Stat(logPath + ".1")
	if err != nil || stBak.Size() == 0 {
		t.Fatalf("ротированный файл .1 не создан: st=%+v err=%v", stBak, err)
	}
}
