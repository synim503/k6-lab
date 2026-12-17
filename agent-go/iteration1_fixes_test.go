package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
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
)

func TestIter1JournalOpenHealsTailCompactGenRollbackAndCompactZeroMeta(t *testing.T) {
	// 1. OpenJournal должен сразу лечить оборванный хвост на диске ДО первого ReadBatchAfter/Append
	dir := t.TempDir()
	line1 := `{"type":"PREPARED","seq":1,"ts":10,"runId":"r1"}` + "\n"
	torn := line1 + `{"type":"LOG_BATCH","seq":2,"torn-tail`
	jPath := filepath.Join(dir, "journal.jsonl")
	if err := os.WriteFile(jPath, []byte(torn), 0o644); err != nil {
		t.Fatal(err)
	}
	j, err := OpenJournal(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	st, err := os.Stat(jPath)
	if err != nil || st.Size() != int64(len(line1)) {
		t.Fatalf("OpenJournal обязан усечь оборванный хвост сразу при открытии: size=%d want=%d err=%v",
			st.Size(), len(line1), err)
	}
	batch, lseq, off, gen1 := j.ReadBatchAfter(0, 0, 0, 10, 1<<20)
	if len(batch) != 1 || lseq != 1 || off != int64(len(line1)) || gen1 < 2 {
		t.Fatalf("неожиданный результат ReadBatchAfter после OpenJournal tail-heal: len=%d lseq=%d off=%d gen=%d",
			len(batch), lseq, off, gen1)
	}

	// 2. Если внешний обрыв произошёл перед переоткрытием j.out (ensureOutLocked), compactGen обязан увеличиться,
	// чтобы читатель со старым offset не прыгнул в середину следующей записи!
	j.mu.Lock()
	j.closeOutLocked()
	j.mu.Unlock()
	if f, err := os.OpenFile(jPath, os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
		_, _ = f.Write([]byte(`{"type":"LOG_BATCH","seq":99,"corrupt`))
		_ = f.Close()
	}
	staleBrokenOffset := int64(len(line1) + 20)
	j.Append(func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: 20, RunID: "r1", Code: 0} })

	// Читаем со старыми staleBrokenOffset и gen1: из-за смены compactGen оффсет обязан сброситься в 0 и вернуть чистый seq=2!
	batch2, lseq2, _, gen2 := j.ReadBatchAfter(1, staleBrokenOffset, gen1, 10, 1<<20)
	if gen2 <= gen1 || len(batch2) != 1 || lseq2 != 2 {
		t.Fatalf("compactGen не увеличился при лечении хвоста в ensureOutLocked: gen1=%d gen2=%d len=%d lseq2=%d",
			gen1, gen2, len(batch2), lseq2)
	}

	// 3. Ошибка записи в Append НЕ должна двигать j.lastSeq и обязана инкрементировать compactGen
	readOnlyF, err := os.Open(jPath) // открыт только на чтение -> f.Write вернёт ошибку!
	if err != nil {
		t.Fatal(err)
	}
	j.mu.Lock()
	j.closeOutLocked()
	j.out = readOnlyF
	beforeGen := j.compactGen
	j.mu.Unlock()

	if raw := j.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 30, RunID: "r2"} }); raw != nil {
		t.Fatalf("при ошибке записи на диск Append не должен возвращать неподтверждённый кадр: %s", raw)
	}
	_ = readOnlyF.Close()
	if j.LastSeq() != 2 {
		t.Fatalf("j.lastSeq не должен увеличиваться при ошибке записи: got %d, want 2", j.LastSeq())
	}
	j.mu.Lock()
	afterErrGen := j.compactGen
	j.mu.Unlock()
	if afterErrGen <= beforeGen {
		t.Fatalf("compactGen должен увеличиваться при откате ошибки записи: before=%d after=%d", beforeGen, afterErrGen)
	}

	// Следующая успешная запись должна получить seq=3 (без дыры и без коллизии)
	raw3 := j.Append(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: 40, RunID: "r2"} })
	if raw3 == nil || j.LastSeq() != 3 || !strings.Contains(string(raw3), `"seq":3`) {
		t.Fatalf("следующая запись после ошибки диска должна получить seq=3: lastSeq=%d raw=%s", j.LastSeq(), raw3)
	}

	// 4. compact() при written == 0: если saveMeta(true) падает, journal.jsonl НЕ должен усекаться в 0 (защита от отката seq)
	dirZero := t.TempDir()
	jZero, err := OpenJournal(dirZero, 500)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		jZero.Append(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: 1, RunID: "rz", Lines: []LogLine{{Line: strings.Repeat("x", 80)}}}
		})
	}
	// Блокируем атомарное переименование journal.meta, создав каталог с именем journal.meta
	_ = os.Remove(filepath.Join(dirZero, "journal.meta"))
	if err := os.Mkdir(filepath.Join(dirZero, "journal.meta"), 0o755); err != nil {
		t.Fatal(err)
	}
	jZero.mu.Lock()
	jZero.acked = jZero.lastSeq
	jZero.compact() // written == 0, но saveMeta(true) обязан упасть ДО Truncate(0)!
	jZero.mu.Unlock()
	stZero, err := os.Stat(filepath.Join(dirZero, "journal.jsonl"))
	if err != nil || stZero.Size() == 0 {
		t.Fatalf("journal.jsonl был усечён до сохранения journal.meta: st=%+v err=%v", stZero, err)
	}
	_ = os.Remove(filepath.Join(dirZero, "journal.meta"))
	_ = jZero.Close()
}

func TestIter1ReservePortHonorsKernelReserved6565RangeAndFallbacks(t *testing.T) {
	runs := NewRunManager(&Config{Home: t.TempDir()}, func(factory func(seq int64) any) {})
	defer runs.Shutdown()

	// 1. Явный свободный порт из 6565..6800 (как передают RunOrchestrator и PrometheusDiagnostics) должен приниматься!
	var freeReserved int
	for cand := k6ReservedPortMin; cand <= k6ReservedPortMax; cand++ {
		if l, err := net.Listen("tcp", "127.0.0.1:"+jsonNumber(int64(cand))); err == nil {
			_ = l.Close()
			freeReserved = cand
			break
		}
	}
	if freeReserved > 0 {
		got, err := runs.reservePort(freeReserved)
		if err != nil || got != freeReserved {
			t.Fatalf("reservePort(%d) должен вернуть запрошенный зарезервированный порт, получено %d (err=%v)", freeReserved, got, err)
		}
	}

	// 2. Привилегированный порт (< 1024) или 0 должен сначала выбирать из 6565..6800
	gotAuto, err := runs.reservePort(80)
	if err != nil {
		t.Fatal(err)
	}
	if freeReserved > 0 && (gotAuto < k6ReservedPortMin || gotAuto > k6ReservedPortMax) {
		t.Fatalf("reservePort(80) должен сначала выбирать из 6565..6800, получено %d", gotAuto)
	}

	// 3. Если весь диапазон 6565..6800 занят в m.usedPorts -> fallback в 16565..26565
	runs.mu.Lock()
	for p := k6ReservedPortMin; p <= k6ReservedPortMax; p++ {
		runs.usedPorts[p] = true
	}
	runs.mu.Unlock()
	gotMid, err := runs.reservePort(0)
	if err != nil || gotMid < k6ApiPortMin || gotMid > k6ApiPortMax {
		t.Fatalf("при исчерпании 6565..6800 ожидался порт из 16565..26565, получено %d (err=%v)", gotMid, err)
	}

	// 4. Если оба диапазона заняты -> fallback на эфемерный :0
	runs.mu.Lock()
	for p := k6ApiPortMin; p <= k6ApiPortMax; p++ {
		runs.usedPorts[p] = true
	}
	runs.mu.Unlock()
	gotEph, err := runs.reservePort(0)
	if err != nil || gotEph <= 0 {
		t.Fatalf("при исчерпании обоих диапазонов ожидался резервный :0 порт, получено %d (err=%v)", gotEph, err)
	}
}

func TestIter1SegmentedResumeNoopZeroScaleLivePlanAtomicityAndFullSegmentArgs(t *testing.T) {
	// 1. buildArgs не должен передавать --execution-segment для полных сегментов 0%:100%, 0/1:1/1, 0.0:1.0
	for _, fullSeg := range []string{"", "0:1", "0%:100%", "0/1:1/1", "0.0:1.0"} {
		p := Prepare{Entrypoint: "main.js", ExecutionSegment: fullSeg, ExecutionSegmentSequence: "0,1"}
		joined := strings.Join(buildArgs(p, "c.json", "s.json", 6565), " ")
		if strings.Contains(joined, "--execution-segment") {
			t.Fatalf("полный сегмент %q не должен передавать --execution-segment: %s", fullSeg, joined)
		}
	}
	partial := strings.Join(buildArgs(Prepare{Entrypoint: "main.js", ExecutionSegment: "25%:75%"}, "c.json", "s.json", 6565), " ")
	if !strings.Contains(partial, "--execution-segment 25%:75%") {
		t.Fatalf("частичный сегмент 25%%:75%% должен передавать --execution-segment: %s", partial)
	}

	// 2. Проверка PAUSE/RESUME с hasPausedVus (включая ScaleVus(0) и холостой RESUME) + атомарность LIVE_PLAN
	var liveVus atomic.Int64
	liveVus.Store(30)
	var failScale atomic.Bool
	var patchCalls atomic.Int32

	k6srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			_, _ = w.Write([]byte(`{"data":{"attributes":{"running":true,"paused":false,"vus":` + jsonNumber(liveVus.Load()) + `,"vus-max":100}}}`))
		case http.MethodPatch:
			patchCalls.Add(1)
			if failScale.Load() {
				http.Error(w, "scale failed", http.StatusServiceUnavailable)
				return
			}
			body, _ := io.ReadAll(r.Body)
			var doc struct {
				Data struct {
					Attributes struct {
						Vus *int `json:"vus"`
					} `json:"attributes"`
				} `json:"data"`
			}
			_ = json.Unmarshal(body, &doc)
			if doc.Data.Attributes.Vus != nil {
				liveVus.Store(int64(*doc.Data.Attributes.Vus))
			}
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer k6srv.Close()

	liveSrv, err := StartLivePlanServer(`[{"name":"opA","fn":"opA","w":10}]`)
	if err != nil {
		t.Fatal(err)
	}
	defer liveSrv.Close()

	runs := NewRunManager(&Config{Home: t.TempDir()}, func(factory func(seq int64) any) {})
	defer runs.Shutdown()
	r := &Run{
		id:           "r-seg2",
		state:        stRunning,
		segmented:    true,
		lastScaleVus: 30,
		api:          &K6Api{base: k6srv.URL, http: k6HTTPClient},
		liveSrv:      liveSrv,
	}
	runs.mu.Lock()
	runs.runs[r.id] = r
	runs.mu.Unlock()

	// RESUME, когда run НЕ на паузе (seg && !softPaused), обязан быть no-op (0 вызовов PATCH)
	if ack := runs.HandleCommand("RESUME", []byte(`{"type":"RESUME","cmdId":"res-noop","runId":"r-seg2"}`)); !ack.Ok {
		t.Fatalf("RESUME noop failed: %+v", ack)
	}
	if patchCalls.Load() != 0 || liveVus.Load() != 30 {
		t.Fatalf("RESUME без паузы не должен дергать PATCH: calls=%d vus=%d", patchCalls.Load(), liveVus.Load())
	}

	// PAUSE -> RESUME -> SCALE_VUS(50) -> повторный RESUME НЕ должен откатывать 50 обратно к старому pausedVus=30!
	_ = runs.HandleCommand("PAUSE", []byte(`{"type":"PAUSE","cmdId":"p1","runId":"r-seg2"}`))
	_ = runs.HandleCommand("RESUME", []byte(`{"type":"RESUME","cmdId":"r1","runId":"r-seg2"}`))
	if r.hasPausedVus || r.pausedVus != 0 {
		t.Fatalf("после RESUME pausedVus/hasPausedVus должны очищаться: pausedVus=%d has=%v", r.pausedVus, r.hasPausedVus)
	}
	_ = runs.HandleCommand("SCALE_VUS", []byte(`{"type":"SCALE_VUS","cmdId":"s50","runId":"r-seg2","vus":50}`))
	_ = runs.HandleCommand("RESUME", []byte(`{"type":"RESUME","cmdId":"r-dup","runId":"r-seg2"}`))
	if liveVus.Load() != 50 {
		t.Fatalf("устаревший pausedVus затёр SCALE_VUS(50): liveVus=%d", liveVus.Load())
	}

	// SCALE_VUS(0) -> PAUSE -> RESUME должен честно восстановить 0 VU!
	_ = runs.HandleCommand("SCALE_VUS", []byte(`{"type":"SCALE_VUS","cmdId":"s0","runId":"r-seg2","vus":0}`))
	_ = runs.HandleCommand("PAUSE", []byte(`{"type":"PAUSE","cmdId":"p0","runId":"r-seg2"}`))
	if !r.softPaused || !r.hasPausedVus || r.pausedVus != 0 {
		t.Fatalf("PAUSE при 0 VU: softPaused=%v has=%v pausedVus=%d", r.softPaused, r.hasPausedVus, r.pausedVus)
	}
	_ = runs.HandleCommand("RESUME", []byte(`{"type":"RESUME","cmdId":"r0","runId":"r-seg2"}`))
	if r.softPaused || liveVus.Load() != 0 {
		t.Fatalf("RESUME после паузы на 0 VU должен оставить 0 VU: softPaused=%v liveVus=%d", r.softPaused, liveVus.Load())
	}

	// LIVE_PLAN: при ошибке ScaleVus план в liveSrv НЕ должен коммититься (версия остаётся 1 -> 204 на ?v=1)
	failScale.Store(true)
	if ack := runs.HandleCommand("LIVE_PLAN", []byte(`{"type":"LIVE_PLAN","cmdId":"lp-fail","runId":"r-seg2","planJson":"[{\"name\":\"opB\",\"fn\":\"opB\",\"w\":99}]","vus":20}`)); ack.Ok {
		t.Fatal("LIVE_PLAN должен вернуть ошибку при отказе ScaleVus")
	}
	resp, err := http.Get(liveSrv.URL + "?v=1")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("при ошибке ScaleVus версия liveSrv не должна была увеличиться (ожидался 204, получен %d)", resp.StatusCode)
	}

	// LIVE_PLAN: невалидный JSON отклоняется до вызова ScaleVus
	failScale.Store(false)
	beforeBad := patchCalls.Load()
	if ack := runs.HandleCommand("LIVE_PLAN", []byte(`{"type":"LIVE_PLAN","cmdId":"lp-bad","runId":"r-seg2","planJson":"{broken","vus":20}`)); ack.Ok {
		t.Fatal("LIVE_PLAN с битым JSON должен отклоняться")
	}
	if patchCalls.Load() != beforeBad {
		t.Fatal("ScaleVus не должен вызываться при невалидном PlanJSON")
	}
}

func TestIter1LifecycleSerializationPostExitScrubAndFastK6ApiCancel(t *testing.T) {
	home := t.TempDir()

	// Создаём минимальный архив скрипта
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	zf, _ := zw.Create("main.js")
	_, _ = zf.Write([]byte("export default function() {}\n"))
	_ = zw.Close()
	zipBytes := zipBuf.Bytes()

	artSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(zipBytes)
	}))
	defer artSrv.Close()

	// Фейковый бинарь k6, который пишет summary.json, ждёт немного (чтобы успел прийти конкурентный STOP) и выходит без открытия REST API порта
	var fakeK6 string
	if isWindows() {
		fakeK6 = filepath.Join(home, "fake-k6.bat")
		script := "@echo off\r\n" +
			":loop\r\n" +
			"if \"%~1\"==\"\" goto run\r\n" +
			"if \"%~1\"==\"--summary-export\" (\r\n" +
			"  echo {\"metrics\":{}}> \"%~2\"\r\n" +
			"  shift\r\n" +
			")\r\n" +
			"shift\r\n" +
			"goto loop\r\n" +
			":run\r\n" +
			"ping -n 2 127.0.0.1 >nul\r\n" +
			"exit /b 0\r\n"
		if err := os.WriteFile(fakeK6, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	} else {
		fakeK6 = filepath.Join(home, "fake-k6.sh")
		script := "#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--summary-export\" ]; then\n    printf '{\"metrics\":{}}' > \"$2\"\n    shift 2\n    continue\n  fi\n  shift\ndone\nsleep 0.2\nexit 0\n"
		if err := os.WriteFile(fakeK6, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	j, err := OpenJournal(filepath.Join(home, "data"), 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	// 1. Детерминированная проверка гонки PREPARED vs STOP:
	// задерживаем запись PREPARED внутри m.emit на 30 мс и одновременно вызываем STOP — благодаря r.eventMu EXIT обязан лечь ПОСЛЕ PREPARED!
	inEmitPrepared := make(chan struct{})
	var prepOnce sync.Once
	inEmitRunning := make(chan struct{})
	var runOnce sync.Once

	var evMu sync.Mutex
	eventsByRun := map[string][]string{}

	runs := NewRunManager(&Config{Home: home, K6Path: fakeK6}, func(factory func(seq int64) any) {
		probe := factory(1)
		switch v := probe.(type) {
		case Prepared:
			if v.RunID == "run-race-prep" {
				prepOnce.Do(func() { close(inEmitPrepared) })
				time.Sleep(30 * time.Millisecond)
			}
		case Status:
			if v.RunID == "run-clean" && v.State == stRunning {
				runOnce.Do(func() { close(inEmitRunning) })
				time.Sleep(30 * time.Millisecond)
			}
		}
		raw := j.Append(factory)
		if raw == nil {
			return
		}
		var hdr journalHeader
		_ = json.Unmarshal(raw, &hdr)
		label := hdr.Type
		if label == "STATUS" {
			var s Status
			_ = json.Unmarshal(raw, &s)
			label = "STATUS:" + s.State
		}
		evMu.Lock()
		eventsByRun[hdr.RunID] = append(eventsByRun[hdr.RunID], label)
		evMu.Unlock()
	})
	defer runs.Shutdown()
	runs.SetJournal(j)

	prepRaceRaw, _ := json.Marshal(Prepare{
		CmdID:       "c-prep-race",
		RunID:       "run-race-prep",
		ArtifactURL: artSrv.URL + "/script.zip",
		Entrypoint:  "main.js",
	})
	if ack := runs.HandleCommand("PREPARE", prepRaceRaw); !ack.Ok {
		t.Fatalf("PREPARE race failed: %+v", ack)
	}
	<-inEmitPrepared
	if ack := runs.HandleCommand("STOP", []byte(`{"type":"STOP","cmdId":"c-stop-prep","runId":"run-race-prep"}`)); !ack.Ok {
		t.Fatalf("STOP race-prep failed: %+v", ack)
	}
	evMu.Lock()
	gotPrepEvents := append([]string(nil), eventsByRun["run-race-prep"]...)
	evMu.Unlock()
	if len(gotPrepEvents) != 2 || gotPrepEvents[0] != "PREPARED" || gotPrepEvents[1] != "EXIT" {
		t.Fatalf("EXIT обогнал PREPARED при конкурентном STOP: %v", gotPrepEvents)
	}

	// 2. Детерминированная проверка гонки STATUS:RUNNING vs STOP + немедленной очистки секретов и диска в awaitExit
	prep := Prepare{
		CmdID:       "c-prep",
		RunID:       "run-clean",
		ArtifactURL: artSrv.URL + "/script.zip",
		Entrypoint:  "main.js",
		Env:         map[string]string{"API_SECRET": "${secret:MY_SEC}"},
		Secrets:     map[string]string{"MY_SEC": "super-secret-value"},
	}
	prepRaw, _ := json.Marshal(prep)
	if ack := runs.HandleCommand("PREPARE", prepRaw); !ack.Ok {
		t.Fatalf("PREPARE failed: %+v", ack)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		r := runs.get("run-clean")
		if r != nil && r.getState() == stPrepared {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	startAt := time.Now().UnixMilli()
	startRaw, _ := json.Marshal(Start{CmdID: "c-start", RunID: "run-clean", StartAt: startAt})
	t0 := time.Now()
	if ack := runs.HandleCommand("START", startRaw); !ack.Ok {
		t.Fatalf("START failed: %+v", ack)
	}
	// Дожидаемся входа launch в m.emit(STATUS:RUNNING) и бьём конкурентным STOP!
	select {
	case <-inEmitRunning:
	case <-time.After(3 * time.Second):
		t.Fatal("не дождались запуска k6 (STATUS:RUNNING)")
	}
	_ = runs.HandleCommand("STOP", []byte(`{"type":"STOP","cmdId":"c-stop","runId":"run-clean"}`))

	for time.Now().Before(deadline) {
		r := runs.get("run-clean")
		if r != nil && r.getState() == stExited {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	elapsed := time.Since(t0)
	if elapsed > 2200*time.Millisecond {
		t.Fatalf("awaitExit завис (вероятно, на K6Api startup retry): %v", elapsed)
	}

	r := runs.get("run-clean")
	if r == nil || r.getState() != stExited {
		t.Fatalf("run-clean должен перейти в EXITED: %+v", r)
	}

	// Fix 7: сразу после awaitExit (до 10-минутного таймера) каталог r.dir обязан быть удалён, секреты и cmd зачищены, а AgentRuns().Pid == nil
	if _, err := os.Stat(r.dir); !os.IsNotExist(err) {
		t.Fatalf("r.dir должен удаляться немедленно в awaitExit, но существует: err=%v", err)
	}
	r.mu.Lock()
	scrubbed := len(r.prep.Secrets) == 0 && r.prep.RunID == "" && r.env == nil && r.masker == nil && r.notes == nil && r.work == "" && r.cmd == nil
	r.mu.Unlock()
	if !scrubbed {
		t.Fatal("секреты/окружение/cmd не были зачищены в памяти сразу после выхода")
	}
	for _, ar := range runs.AgentRuns() {
		if ar.RunID == "run-clean" && ar.Pid != nil {
			t.Fatalf("AgentRuns() не должен возвращать устаревший Pid для EXITED run: %+v", ar)
		}
	}

	// Fix 5: проверка строгого порядка lifecycle-событий: PREPARED -> STATUS:RUNNING -> STATUS:STOPPING -> EXIT
	evMu.Lock()
	gotEvents := append([]string(nil), eventsByRun["run-clean"]...)
	evMu.Unlock()
	idxOf := func(target string) int {
		for i, e := range gotEvents {
			if e == target {
				return i
			}
		}
		return -1
	}
	iPrep := idxOf("PREPARED")
	iRun := idxOf("STATUS:RUNNING")
	iStop := idxOf("STATUS:STOPPING")
	iExit := idxOf("EXIT")
	if iPrep < 0 || iRun < 0 || iExit < 0 || !(iPrep < iRun && iRun < iExit) {
		t.Fatalf("нарушен порядок lifecycle-событий: %v", gotEvents)
	}
	if iStop >= 0 && !(iRun < iStop && iStop < iExit) {
		t.Fatalf("STATUS:STOPPING вне интервала (RUNNING..EXIT): %v", gotEvents)
	}

	// Fix 9: прямая проверка мгновенной отмены K6Api.StatusContext(ctx) во время 2.5с окна startup retry
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedPort := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	deadApi := NewK6Api(closedPort)
	cctx, ccancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer ccancel()
	retryStart := time.Now()
	_, serr := deadApi.StatusContext(cctx)
	retryDur := time.Since(retryStart)
	if serr == nil || retryDur > 500*time.Millisecond {
		t.Fatalf("StatusContext должен прерывать startup retry сразу по отмене ctx: dur=%v err=%v", retryDur, serr)
	}
}

func TestIter1ConnCloseDropsQueueAndCleanupFlushesPendingAckAndReschedules(t *testing.T) {
	home := t.TempDir()
	j, err := OpenJournal(filepath.Join(home, "data"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	var executed atomic.Int32
	runs := NewRunManager(&Config{Home: home}, func(factory func(seq int64) any) {
		j.Append(factory)
	})
	defer runs.Shutdown()
	runs.SetJournal(j)
	runs.cleanupDelay = 10 * time.Minute
	runs.cleanupRetryDelay = 25 * time.Millisecond

	conn := NewConn(&Config{
		Home:              home,
		K6Path:            filepath.Join(home, "missing-k6"),
		HeartbeatInterval: time.Second,
		ReconnectMin:      50 * time.Millisecond,
		ReconnectMax:      100 * time.Millisecond,
	}, j, runs, NewSystemMetrics(home))

	// 1. CLEANUP без подтверждённого ACK в журнале обязан перепланировать быстрый таймер cleanupRetryDelay (25 мс вместо 10 мин)
	code := 0
	rUnacked := &Run{id: "r-unacked", state: stExited, exitCode: &code}
	runs.mu.Lock()
	runs.runs[rUnacked.id] = rUnacked
	runs.mu.Unlock()
	runs.emitFinal(rUnacked, func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, RunID: rUnacked.id, Code: 0} })

	// Вызываем CLEANUP до прихода ACK: run остаётся, но взводится быстрый retry-таймер
	_ = runs.HandleCommand("CLEANUP", []byte(`{"type":"CLEANUP","cmdId":"cl-early","runId":"r-unacked"}`))
	if runs.get("r-unacked") == nil {
		t.Fatal("r-unacked не должен удаляться до ACK")
	}
	j.Ack(j.LastSeq())
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) && runs.get("r-unacked") != nil {
		time.Sleep(10 * time.Millisecond)
	}
	if runs.get("r-unacked") != nil {
		t.Fatal("CLEANUP при неподтверждённых событиях должен был перепланировать cleanupRetryDelay и удалить run вскоре после ACK")
	}

	// 2. Conn.handleCommand("CLEANUP") обязан синхронно сбрасывать отложенный c.ackTarget в журнал ДО проверки hasUnackedEvents!
	rPending := &Run{id: "r-pending-ack", state: stExited, exitCode: &code}
	runs.mu.Lock()
	runs.runs[rPending.id] = rPending
	runs.mu.Unlock()
	runs.emitFinal(rPending, func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, RunID: rPending.id, Code: 0} })

	// Имитируем приход ACK: ackTarget уже атомарно обновлён в readLoop, но фоновый ackWorker ещё не успел вызвать j.Ack
	conn.ackTarget.Store(j.LastSeq())
	conn.handleCommand("CLEANUP", []byte(`{"type":"CLEANUP","cmdId":"cl-sync","runId":"r-pending-ack"}`))
	if runs.get("r-pending-ack") != nil {
		t.Fatal("Conn.handleCommand(CLEANUP) должен сбросить ackTarget в journal.Ack и сразу удалить EXITED run")
	}

	// 3. startCommandWorker проверяет cmdClosed ДО выборки очереди: Close() мгновенно отбрасывает хвост очереди
	conn2 := NewConn(&Config{Home: home, ReconnectMin: time.Second, ReconnectMax: time.Second}, nil, runs, nil)
	conn2.cmdMu.Lock() // удерживаем cmdMu, пока кладём пачку команд в очередь и вызываем Close()
	conn2.enqueueCommand("STOP_ALL", []byte(`{"type":"STOP_ALL","cmdId":"q1"}`))
	for i := 0; i < 20; i++ {
		conn2.enqueueCommand("STOP_ALL", []byte(`{"type":"STOP_ALL","cmdId":"q-tail"}`))
	}
	// Даём воркеру взять ровно первый элемент q1 и встать на cmdMu.Lock()
	time.Sleep(20 * time.Millisecond)
	closeDone := make(chan struct{})
	go func() {
		conn2.Close()
		close(closeDone)
	}()
	time.Sleep(10 * time.Millisecond)
	conn2.cmdMu.Unlock()

	select {
	case <-closeDone:
	case <-time.After(time.Second):
		t.Fatal("Conn.Close() завис на разборе очереди команд")
	}
	conn2.cmdQMu.Lock()
	remQueue := len(conn2.cmdQueue)
	conn2.cmdQMu.Unlock()
	if remQueue != 0 {
		t.Fatalf("очередь команд должна очищаться при Close(): len=%d", remQueue)
	}

	// 4. k6Version(cancelledCtx) мгновенно выходит без запуска подпроцесса
	cancelCtx, cancelFn := context.WithCancel(context.Background())
	cancelFn()
	var slowBin string
	if isWindows() {
		slowBin = filepath.Join(home, "slow-k6.bat")
		_ = os.WriteFile(slowBin, []byte("@echo off\r\npowershell -NoProfile -Command \"Start-Sleep -Seconds 5\"\r\n"), 0o755)
	} else {
		slowBin = filepath.Join(home, "slow-k6.sh")
		_ = os.WriteFile(slowBin, []byte("#!/bin/sh\nsleep 5\n"), 0o755)
	}
	connSlow := NewConn(&Config{Home: home, K6Path: slowBin, ReconnectMin: time.Second, ReconnectMax: time.Second}, nil, nil, nil)
	defer connSlow.Close()
	tSlow := time.Now()
	_ = connSlow.k6Version(cancelCtx)
	if time.Since(tSlow) > 200*time.Millisecond {
		t.Fatalf("k6Version с отменённым контекстом не должен запускать долгий процесс: %v", time.Since(tSlow))
	}
	_ = executed.Load()
	_ = exec.ErrNotFound
}

func TestIter1RWProxyPoolingLabelPresizeAndLiveInternalFiltering(t *testing.T) {
	// 1. isInternalSeries отбрасывает k6lab_internal="1", k6lab_internal="true" и name="k6lab_live_ctrl",
	// но ОБЯЗАТЕЛЬНО сохраняет пользовательские метрики внутри scenario="k6lab_live"!
	if !isInternalSeries([]Label{{"__name__", "k6_http_reqs_total"}, {"k6lab_internal", "true"}, {"scenario", "k6lab_live"}}) {
		t.Fatal("k6lab_internal=\"true\" должен распознаваться как внутренняя серия")
	}
	if !isInternalSeries([]Label{{"__name__", "k6_http_reqs_total"}, {"k6lab_internal", "1"}}) {
		t.Fatal("k6lab_internal=\"1\" должен распознаваться как внутренняя серия")
	}
	if !isInternalSeries([]Label{{"__name__", "k6_http_reqs_total"}, {"name", "k6lab_live_ctrl"}, {"scenario", "k6lab_live"}}) {
		t.Fatal("name=\"k6lab_live_ctrl\" должен распознаваться как внутренняя серия")
	}
	if isInternalSeries([]Label{{"__name__", "k6_http_reqs_total"}, {"scenario", "k6lab_live"}, {"name", "https://target/api"}}) {
		t.Fatal("боевые запросы пользователя в сценарии k6lab_live НЕ должны отбрасываться!")
	}

	// 2. Буферы > 16 МиБ не удерживаются в пулах RWProxy
	oversizedSlice := make([]byte, 0, maxPooledRWBufBytes+1024)
	putPooledBytes(&oversizedSlice)
	gotSlicePtr := getPooledBytes(128)
	if cap(*gotSlicePtr) > maxPooledRWBufBytes {
		t.Fatalf("буфер > 16 МиБ не должен возвращаться в rwByteSlicePool: cap=%d", cap(*gotSlicePtr))
	}
	putPooledBytes(gotSlicePtr)

	// 3. parseTimeSeriesOpts точно предвыделяет ёмкость ts.Labels (len == cap)
	h := nativeFromValues([]float64{0.02, 0.05}, 3)
	rawReq := encodeNative([]Label{
		{"__name__", "custom_latency_seconds"}, // заодно проверяем non-k6_ ветку с единым sample slab!
		{"a", "1"}, {"b", "2"}, {"c", "3"}, {"d", "4"}, {"e", "5"},
	}, h)
	parsed, err := parseWriteRequestOpts(rawReq, false)
	if err != nil || len(parsed) != 1 {
		t.Fatalf("parseWriteRequestOpts: %v %+v", err, parsed)
	}
	if len(parsed[0].Labels) != 6 || cap(parsed[0].Labels) != 6 {
		t.Fatalf("ожидалось точное предвыделение ts.Labels len=6 cap=6, получено len=%d cap=%d",
			len(parsed[0].Labels), cap(parsed[0].Labels))
	}

	p := newRWProxyState(nil, nil)
	out, conv := p.convertClassicAggregated(parsed)
	if conv != 1 || len(out) != numLeBounds+3 {
		t.Fatalf("конвертация non-k6_ гистограммы со slab: conv=%d len=%d", conv, len(out))
	}
	for _, s := range out {
		if len(s.Samples) != 1 || cap(s.Samples) != 1 {
			t.Fatalf("срез Samples из slab должен иметь len=1 cap=1: len=%d cap=%d", len(s.Samples), cap(s.Samples))
		}
	}
}

func TestIter1ExtractZipAndSplitDataContextCancellation(t *testing.T) {
	dir := t.TempDir()

	// 1. extractZip прерывается по отменённому контексту
	zipPath := filepath.Join(dir, "bundle.zip")
	{
		f, err := os.Create(zipPath)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(f)
		w, _ := zw.Create("big.csv")
		chunk := bytes.Repeat([]byte("a,b,c,d\n"), 32*1024) // 256 КБ
		for i := 0; i < 8; i++ {                            // 2 МБ (> 1 МиБ порога проверки ctx)
			_, _ = w.Write(chunk)
		}
		_ = zw.Close()
		_ = f.Close()
	}
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := extractZip(cancelCtx, zipPath, filepath.Join(dir, "uz")); !errors.Is(err, context.Canceled) {
		t.Fatalf("extractZip должен вернуть context.Canceled, получено: %v", err)
	}

	// 2. countRows и splitData прерываются по отменённому контексту и не оставляют .split.tmp
	csvPath := filepath.Join(dir, "users.csv")
	origCSV := "id,name\n1,alice\n2,bob\n3,charlie\n"
	if err := os.WriteFile(csvPath, []byte(origCSV), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := countRows(cancelCtx, csvPath, true); !errors.Is(err, context.Canceled) {
		t.Fatalf("countRows должен вернуть context.Canceled, получено: %v", err)
	}
	s, _ := parseFraction("0")
	e, _ := parseFraction("1/2")
	if _, _, _, err := splitData(cancelCtx, csvPath, s, e, true); !errors.Is(err, context.Canceled) {
		t.Fatalf("splitData должен вернуть context.Canceled, получено: %v", err)
	}
	if _, err := os.Stat(csvPath + ".split.tmp"); !os.IsNotExist(err) {
		t.Fatalf(".split.tmp должен удаляться при отмене контекста: err=%v", err)
	}
	afterBytes, _ := os.ReadFile(csvPath)
	if string(afterBytes) != origCSV {
		t.Fatalf("исходный CSV повреждён при отменённом splitData: %q", string(afterBytes))
	}
}
