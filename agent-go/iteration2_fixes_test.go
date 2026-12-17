package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestIter2LogBatcherLineAndByteChunking(t *testing.T) {
	// 1. Ограничение по числу строк (<= 250 строк на батч) и Dropped только в первом чанке
	var emitted []LogBatch
	b := &LogBatcher{
		runID: "run-chunk-lines",
		limit: 10000,
		emit: func(factory func(seq int64) any) {
			emitted = append(emitted, factory(int64(len(emitted)+1)).(LogBatch))
		},
		stop: make(chan struct{}),
		done: make(chan struct{}),
	}
	close(b.done)

	for i := 0; i < 610; i++ {
		b.buf = append(b.buf, LogLine{Ts: int64(i), Stream: "stdout", Line: "short line"})
	}
	b.dropped = 19
	b.Flush()

	if len(emitted) != 3 {
		t.Fatalf("ожидалось 3 чанка для 610 строк (250+250+110), получено %d", len(emitted))
	}
	wantCounts := []int{250, 250, 110}
	wantDropped := []int64{19, 0, 0}
	for i, batch := range emitted {
		if len(batch.Lines) != wantCounts[i] {
			t.Fatalf("чанк %d: len(Lines)=%d, want %d", i, len(batch.Lines), wantCounts[i])
		}
		if batch.Dropped != wantDropped[i] {
			t.Fatalf("чанк %d: Dropped=%d, want %d", i, batch.Dropped, wantDropped[i])
		}
	}

	// 2. Ограничение по суммарному UTF-8 объёму строк (<= 512 КБ на батч, защита от 4 MiB WebSocket 1009)
	emitted = nil
	heavyLine := strings.Repeat("Ж", 10*1024) // 20 КБ в UTF-8 (10240 двухбайтовых кириллических рун -> проверяем учёт UTF-8 байт, а не рун)
	for i := 0; i < 60; i++ {                 // 60 * 20 КБ = 1200 КБ (> 2 * 512 КБ)
		b.buf = append(b.buf, LogLine{Ts: int64(i), Stream: "stderr", Line: heavyLine})
	}
	b.dropped = 7
	b.Flush()

	// 25 строк * 20 КБ = 500 КБ <= 512 КБ; 26 строк = 520 КБ > 512 КБ -> чанки 25, 25, 10
	if len(emitted) != 3 {
		t.Fatalf("ожидалось 3 чанка по 512 КБ лимиту (25+25+10), получено %d", len(emitted))
	}
	totalLines := 0
	for i, batch := range emitted {
		totalLines += len(batch.Lines)
		sumBytes := 0
		for _, l := range batch.Lines {
			sumBytes += len(l.Line)
		}
		if sumBytes > maxLogBatchBytes {
			t.Fatalf("чанк %d превысил лимит %d байт: %d", i, maxLogBatchBytes, sumBytes)
		}
		rawJSON, err := json.Marshal(batch)
		if err != nil {
			t.Fatal(err)
		}
		if len(rawJSON) >= 1<<20 {
			t.Fatalf("JSON-кадр LOG_BATCH слишком велик (%d байт)", len(rawJSON))
		}
		wantD := int64(0)
		if i == 0 {
			wantD = 7
		}
		if batch.Dropped != wantD {
			t.Fatalf("байтовый чанк %d: Dropped=%d, want %d", i, batch.Dropped, wantD)
		}
	}
	if totalLines != 60 {
		t.Fatalf("потеряны строки при байтовом чанкинге: got %d, want 60", totalLines)
	}

	// 3. Flush при пустом буфере и ненулевом dropped отправляет ровно один пустой слайс Lines: []
	emitted = nil
	b.dropped = 42
	b.Flush()
	if len(emitted) != 1 || emitted[0].Lines == nil || len(emitted[0].Lines) != 0 || emitted[0].Dropped != 42 {
		t.Fatalf("некорректный dropped-only батч: %+v", emitted)
	}
}

func TestIter2RWProxyDynamicSchemaDownscalingAndPhaseLabel(t *testing.T) {
	p := newRWProxyState(nil, nil)

	mkHistSeries := func(metric, ep, phase string, allVals []float64, schema int32, ts int64) []TimeSeries {
		h := nativeFromValues(allVals, schema)
		h.Ts = ts
		lbls := []Label{
			{"__name__", metric},
			{"expected_response", "true"},
			{"name", ep},
			{"phase", phase},
			{"scenario", "checkout"},
			{"test_run_id", "202"},
		}
		s, err := parseWriteRequest(encodeNative(lbls, h))
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	extractClassic := func(series []TimeSeries, metric, wantPhase string) (buckets []float64, inf, count, sum float64) {
		bMap := make(map[string]float64, numLeBounds+1)
		foundCount := false
		for _, s := range series {
			var mName, le, ph string
			for _, l := range s.Labels {
				switch l.Name {
				case "__name__":
					mName = l.Value
				case "le":
					le = l.Value
				case "phase":
					ph = l.Value
				}
			}
			if ph != wantPhase {
				continue
			}
			switch mName {
			case metric + "_bucket":
				bMap[le] = s.Samples[0].Value
			case metric + "_count":
				count = s.Samples[0].Value
				foundCount = true
			case metric + "_sum":
				sum = s.Samples[0].Value
			}
		}
		if !foundCount {
			t.Fatalf("не найдена классическая серия %s_count с phase=%q", metric, wantPhase)
		}
		buckets = make([]float64, len(leLabels))
		for i, lbl := range leLabels {
			v, ok := bMap[lbl]
			if !ok {
				t.Fatalf("отсутствует корзина le=%s для phase=%q", lbl, wantPhase)
			}
			buckets[i] = v
		}
		inf = bMap["+Inf"]
		return
	}

	assertMonotonicAndExact := func(step string, buckets []float64, inf, count, wantCount, sum, wantSum float64) {
		t.Helper()
		if count != wantCount || inf != wantCount {
			t.Fatalf("%s: count=%v inf=%v, ожидалось ровно %v (без задвоения при смене schema!)", step, count, inf, wantCount)
		}
		if math.Abs(sum-wantSum) > 1e-6 {
			t.Fatalf("%s: sum=%v, want %v", step, sum, wantSum)
		}
		for i := 1; i < len(buckets); i++ {
			if buckets[i] < buckets[i-1]-1e-9 {
				t.Fatalf("%s: нарушена монотонность корзин на i=%d: %v < %v", step, i, buckets[i], buckets[i-1])
			}
		}
		if buckets[len(buckets)-1] != wantCount {
			t.Fatalf("%s: старшая корзина сетки le=%s равна %v, ожидалось %v (задвоение корзин при укрупнении схемы!)",
				step, leLabels[len(leLabels)-1], buckets[len(buckets)-1], wantCount)
		}
	}

	// Накапливаем наблюдения и имитируем реальное поведение k6: schema 3 -> schema 2 -> schema 1 на одной кумулятивной серии!
	var obs []float64
	var wantSum float64
	addObs := func(vals ...float64) {
		for _, v := range vals {
			obs = append(obs, v)
			wantSum += v
		}
	}

	// Push 1 (schema 3): 40 измерений в разных мелких ячейках сетки 2^(m/8)
	for i := 0; i < 40; i++ {
		addObs(0.015 + float64(i)*0.003) // 15..132 мс
	}
	out1, _ := p.convertClassicAggregated(mkHistSeries("k6_op_duration_seconds", "op-pay", "main", obs, 3, 1000))
	b1, inf1, c1, s1 := extractClassic(out1, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push1(schema=3)", b1, inf1, c1, 40, s1, wantSum)

	// Push 2 (schema 2): k6 укрупнил схему 3 -> 2 (старые 40 измерений перегруппировались в чётные ячейки m) + 25 новых измерений
	for i := 0; i < 25; i++ {
		addObs(0.200 + float64(i)*0.025) // 200..800 мс
	}
	out2, _ := p.convertClassicAggregated(mkHistSeries("k6_op_duration_seconds", "op-pay", "main", obs, 2, 2000))
	b2, inf2, c2, s2 := extractClassic(out2, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push2(schema=3->2)", b2, inf2, c2, 65, s2, wantSum)

	// Push 3 (schema 1): k6 укрупнил схему 2 -> 1 + пришли как очень быстрые (0.0005 с), так и медленные (2.4 с) измерения
	for i := 0; i < 15; i++ {
		if i%2 == 0 {
			addObs(0.0005)
		} else {
			addObs(1.5 + float64(i)*0.1)
		}
	}
	out3, _ := p.convertClassicAggregated(mkHistSeries("k6_op_duration_seconds", "op-pay", "main", obs, 1, 3000))
	b3, inf3, c3, s3 := extractClassic(out3, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push3(schema=2->1)", b3, inf3, c3, 80, s3, wantSum)

	// Push 4 (schema 1 без новых измерений в младших корзинах, +5 измерений на 3.0 с): проверяем, что сохранённый effPer не двоит на следующем тике
	for i := 0; i < 5; i++ {
		addObs(3.0)
	}
	out4, _ := p.convertClassicAggregated(mkHistSeries("k6_op_duration_seconds", "op-pay", "main", obs, 1, 4000))
	b4, inf4, c4, s4 := extractClassic(out4, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push4(schema=1 steady)", b4, inf4, c4, 85, s4, wantSum)

	// Push 5: проверяем сохранение метки phase="warmup" отдельно от phase="main" на k6_op_duration_seconds
	warmupVals := []float64{0.02, 0.03, 0.04, 0.05, 0.06}
	warmupSum := 0.20
	var mixed []TimeSeries
	mixed = append(mixed, mkHistSeries("k6_op_duration_seconds", "op-pay", "warmup", warmupVals, 3, 5000)...)
	addObs(0.10)
	mixed = append(mixed, mkHistSeries("k6_op_duration_seconds", "op-pay", "main", obs, 1, 5000)...)

	out5, conv5 := p.convertClassicAggregated(mixed)
	if conv5 != 2 {
		t.Fatalf("ожидалась конвертация 2 гистограмм (warmup и main), получено %d", conv5)
	}
	bw, infw, cw, sw := extractClassic(out5, "k6_op_duration_seconds", "warmup")
	assertMonotonicAndExact("push5(phase=warmup)", bw, infw, cw, 5, sw, warmupSum)
	bm, infm, cm, sm := extractClassic(out5, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push5(phase=main)", bm, infm, cm, 86, sm, wantSum)

	// Push 6: сброс счётчика (Count уменьшился с 86 до 4 при рестарте серии на schema=3) корректно прибавляет +4 -> 90
	resetVals := []float64{0.01, 0.02, 0.03, 0.04}
	out6, _ := p.convertClassicAggregated(mkHistSeries("k6_op_duration_seconds", "op-pay", "main", resetVals, 3, 6000))
	b6, inf6, c6, s6 := extractClassic(out6, "k6_op_duration_seconds", "main")
	assertMonotonicAndExact("push6(counter-reset)", b6, inf6, c6, 90, s6, wantSum+0.10)
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestIter2CleanupWaitsForActiveDoPrepare(t *testing.T) {
	home := t.TempDir()

	downloadEntered := make(chan struct{})
	releaseDownload := make(chan struct{})
	var enterOnce, releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(releaseDownload) })

	j, err := OpenJournal(filepath.Join(home, "data"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()

	fakeK6 := filepath.Join(home, "fake-k6")
	if err := os.WriteFile(fakeK6, []byte("stub"), 0o755); err != nil {
		t.Fatal(err)
	}

	runs := NewRunManager(&Config{Home: home, K6Path: fakeK6}, func(factory func(seq int64) any) {
		j.Append(factory)
	})
	defer runs.Shutdown()
	runs.SetJournal(j)
	runs.cleanupDelay = 15 * time.Millisecond
	runs.cleanupRetryDelay = 15 * time.Millisecond
	// Имитируем блокирующую операцию внутри prepareSteps, которая ещё завершается после отмены r.ctx командой STOP
	runs.httpc = &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			enterOnce.Do(func() { close(downloadEntered) })
			<-releaseDownload
			return nil, context.Canceled
		}),
	}

	prepRaw, _ := json.Marshal(Prepare{
		CmdID:       "prep-1",
		RunID:       "run-prep-race",
		ArtifactURL: "http://127.0.0.1:9/bundle.zip",
		Entrypoint:  "main.js",
	})
	if ack := runs.HandleCommand("PREPARE", prepRaw); !ack.Ok {
		t.Fatalf("PREPARE failed: %+v", ack)
	}

	select {
	case <-downloadEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("не дождались старта скачивания в doPrepare")
	}

	r := runs.get("run-prep-race")
	if r == nil || !r.isPrepActive() {
		t.Fatalf("ожидался активный doPrepare (prepActive=true), r=%+v", r)
	}
	// Создаём маркерный файл в r.dir, имитируя активную запись doPrepare после отмены ctx
	marker := filepath.Join(r.dir, "in-flight.tmp")
	if err := os.WriteFile(marker, []byte("writing"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Отправляем STOP во время активного doPrepare -> состояние становится EXITED, пишется EXIT
	if ack := runs.HandleCommand("STOP", []byte(`{"type":"STOP","cmdId":"stop-1","runId":"run-prep-race"}`)); !ack.Ok {
		t.Fatalf("STOP failed: %+v", ack)
	}
	// Сервер подтверждает EXIT и присылает CLEANUP, пока горутина doPrepare ещё НЕ вышла!
	j.Ack(j.LastSeq())
	if ack := runs.HandleCommand("CLEANUP", []byte(`{"type":"CLEANUP","cmdId":"clean-1","runId":"run-prep-race"}`)); !ack.Ok {
		t.Fatalf("CLEANUP failed: %+v", ack)
	}

	// Даём сработать и таймеру scheduleCleanupAfter (15 мс), пока doPrepare всё ещё удерживается на барьере
	time.Sleep(40 * time.Millisecond)

	if !r.isPrepActive() {
		t.Fatal("prepActive не должен сбрасываться до выхода из doPrepare")
	}
	if runs.get("run-prep-race") == nil {
		t.Fatal("CLEANUP / таймер не должен вызывать m.remove(r), пока doPrepare ещё активна!")
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("CLEANUP / таймер не должен вызывать os.RemoveAll(r.dir) параллельно с активной doPrepare: err=%v", err)
	}

	// Отпускаем doPrepare: она завершает собственную очистку os.RemoveAll(r.dir), сбрасывает prepActive=false,
	// после чего перепланированный таймер cleanupRetryDelay удаляет run из m.runs.
	releaseOnce.Do(func() { close(releaseDownload) })

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && runs.get("run-prep-race") != nil {
		time.Sleep(10 * time.Millisecond)
	}
	if runs.get("run-prep-race") != nil {
		t.Fatal("после завершения doPrepare перепланированный таймер должен удалить run из m.runs")
	}
	if r.isPrepActive() {
		t.Fatal("после выхода из doPrepare флаг prepActive обязан быть false")
	}
	if _, err := os.Stat(r.dir); !os.IsNotExist(err) {
		t.Fatalf("каталог r.dir должен быть удалён после завершения doPrepare: err=%v", err)
	}
}

func TestIter2BuildCmdEnvDeduplicatesAndStripsProxyHeaders(t *testing.T) {
	base := []string{
		"=C:=C:\\work",
		"PATH=/usr/bin",
		"Path=C:\\Windows\\System32",
		"K6_NO_USAGE_REPORT=false",
		"K6_PROMETHEUS_RW_SERVER_URL=http://host-prom:9090/api/v1/write",
		"K6_PROMETHEUS_RW_HEADERS_Authorization=Bearer host-leaked-secret",
		"k6_prometheus_rw_headers_X_Scope_OrgID=tenant-host",
		"KEEP_ME=1",
	}
	overrides := map[string]string{
		"Z_VAR":                       "last",
		"A_VAR":                       "first",
		"K6_NO_USAGE_REPORT":          "true",
		"K6_PROMETHEUS_RW_SERVER_URL": "http://127.0.0.1:43210/api/v1/write",
	}

	// 1. Unix-режим (точное совпадение регистра) + usingProxy=true
	gotUnixProxy := buildCmdEnvForOS(base, overrides, true, false)
	wantUnixProxy := []string{
		"=C:=C:\\work",
		"PATH=/usr/bin",
		"Path=C:\\Windows\\System32",
		"k6_prometheus_rw_headers_X_Scope_OrgID=tenant-host",
		"KEEP_ME=1",
		"A_VAR=first",
		"K6_NO_USAGE_REPORT=true",
		"K6_PROMETHEUS_RW_SERVER_URL=http://127.0.0.1:43210/api/v1/write",
		"Z_VAR=last",
	}
	if !reflect.DeepEqual(gotUnixProxy, wantUnixProxy) {
		t.Fatalf("Unix usingProxy=true:\ngot:  %q\nwant: %q", gotUnixProxy, wantUnixProxy)
	}

	// 2. Unix-режим + usingProxy=false (хостовый K6_PROMETHEUS_RW_HEADERS_Authorization сохраняется, если не переопределён)
	gotUnixDirect := buildCmdEnvForOS(base, overrides, false, false)
	hasHostAuth := false
	for _, e := range gotUnixDirect {
		if e == "K6_PROMETHEUS_RW_HEADERS_Authorization=Bearer host-leaked-secret" {
			hasHostAuth = true
		}
	}
	if !hasHostAuth {
		t.Fatalf("при usingProxy=false хостовый заголовок не должен вырезаться без переопределения: %q", gotUnixDirect)
	}

	// 3. Windows-режим (регистронезависимая дедупликация и очистка заголовков) + usingProxy=true
	winOverrides := map[string]string{
		"path":               "C:\\k6\\bin",
		"k6_no_usage_report": "true",
	}
	gotWinProxy := buildCmdEnvForOS(base, winOverrides, true, true)
	wantWinProxy := []string{
		"=C:=C:\\work",
		"K6_PROMETHEUS_RW_SERVER_URL=http://host-prom:9090/api/v1/write",
		"KEEP_ME=1",
		"k6_no_usage_report=true",
		"path=C:\\k6\\bin",
	}
	if !reflect.DeepEqual(gotWinProxy, wantWinProxy) {
		t.Fatalf("Windows usingProxy=true:\ngot:  %q\nwant: %q", gotWinProxy, wantWinProxy)
	}

	// 4. Прямой вызов buildCmdEnv соответствует текущей ОС
	gotHost := buildCmdEnv([]string{"FOO=old", "K6_PROMETHEUS_RW_HEADERS_Token=secret"}, map[string]string{"FOO": "new"}, true)
	if !reflect.DeepEqual(gotHost, []string{"FOO=new"}) {
		t.Fatalf("buildCmdEnv: got %q, want [\"FOO=new\"]", gotHost)
	}
}

func TestIter2SplitDataSkipsNoopRewriteDeduplicatesRulesAndEmptyNote(t *testing.T) {
	home := t.TempDir()
	fakeK6 := filepath.Join(home, "fake-k6")
	if err := os.WriteFile(fakeK6, []byte("stub"), 0o755); err != nil {
		t.Fatal(err)
	}

	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	fJs, _ := zw.Create("main.js")
	_, _ = fJs.Write([]byte("export default function() {}\n"))
	fCsv, _ := zw.Create("data/users.csv")
	csvOrig := "id,login\n1,u1\n2,u2\n3,u3\n4,u4\n"
	_, _ = fCsv.Write([]byte(csvOrig))
	fTiny, _ := zw.Create("data/single.csv")
	_, _ = fTiny.Write([]byte("id\nonly1\n"))
	_ = zw.Close()
	zipBytes := zipBuf.Bytes()

	artSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(zipBytes)
	}))
	defer artSrv.Close()

	runs := NewRunManager(&Config{Home: home, K6Path: fakeK6}, func(factory func(seq int64) any) {})
	defer runs.Shutdown()

	// 1. Одиночный генератор (!segmented) + дублирующиеся пути в DataRules -> файл НЕ перезаписывается, правило применяется 1 раз
	rSingle := &Run{
		id:    "r-single",
		dir:   filepath.Join(home, "runs", "r-single"),
		ctx:   context.Background(),
		state: stPreparing,
	}
	pSingle := Prepare{
		RunID:            "r-single",
		ArtifactURL:      artSrv.URL + "/a.zip",
		Entrypoint:       "main.js",
		ExecutionSegment: "0:1",
		DataRules: []DataRule{
			{Path: "data/users.csv", Mode: "SPLIT", HasHeader: true},
			{Path: "./data/users.csv", Mode: "SPLIT", HasHeader: true},
			{Path: "data/sub/../users.csv", Mode: "SPLIT", HasHeader: true},
		},
	}
	if err := runs.prepareSteps(rSingle, pSingle); err != nil {
		t.Fatalf("prepareSteps single: %v", err)
	}
	if len(rSingle.notes) != 1 || rSingle.notes[0] != "Данные data/users.csv: SPLIT, строки 0..3 из 4" {
		t.Fatalf("неожиданные notes при дедупликации одиночного генератора: %q", rSingle.notes)
	}

	// 2. Мультигенераторный сегмент 0:1/2 с дубликатами путей в DataRules (не должен нарезать дважды 4 -> 2 -> 1!)
	// + сегмент 0:1/3 на файле из 1 строки (from=0, to=0 -> "0 строк из 1", а не "0..-1" или "1..0")
	rSeg := &Run{
		id:    "r-seg-dedup",
		dir:   filepath.Join(home, "runs", "r-seg-dedup"),
		ctx:   context.Background(),
		state: stPreparing,
	}
	pSeg := Prepare{
		RunID:            "r-seg-dedup",
		ArtifactURL:      artSrv.URL + "/a.zip",
		Entrypoint:       "main.js",
		ExecutionSegment: "0:1/2",
		DataRules: []DataRule{
			{Path: "data/users.csv", Mode: "SPLIT", HasHeader: true},
			{Path: "./data/users.csv", Mode: "SPLIT", HasHeader: true},
			{Path: "data/single.csv", Mode: "SPLIT", HasHeader: true},
		},
	}
	if err := runs.prepareSteps(rSeg, pSeg); err != nil {
		t.Fatalf("prepareSteps seg: %v", err)
	}
	slicedUsers, err := os.ReadFile(filepath.Join(rSeg.work, "data", "users.csv"))
	if err != nil {
		t.Fatal(err)
	}
	if string(slicedUsers) != "id,login\n1,u1\n2,u2\n" {
		t.Fatalf("дублирующееся правило SPLIT повторно урезало CSV: %q", string(slicedUsers))
	}
	wantNotes := []string{
		"Данные data/users.csv: SPLIT, строки 0..1 из 4",
		"Данные data/single.csv: SPLIT, 0 строк из 1",
	}
	if !reflect.DeepEqual(rSeg.notes, wantNotes) {
		t.Fatalf("notes:\ngot:  %q\nwant: %q", rSeg.notes, wantNotes)
	}

	// 3. Прямой вызов splitData с полным диапазоном [0, total) не пересоздаёт read-only файл через .split.tmp
	roPath := filepath.Join(home, "readonly.csv")
	if err := os.WriteFile(roPath, []byte(csvOrig), 0o444); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(roPath, 0o644)
	s0, _ := parseFraction("0")
	s1, _ := parseFraction("1")
	tot, fr, to, err := splitData(context.Background(), roPath, s0, s1, true)
	if err != nil || tot != 4 || fr != 0 || to != 4 {
		t.Fatalf("splitData full range: tot=%d fr=%d to=%d err=%v", tot, fr, to, err)
	}
	if _, err := os.Stat(roPath + ".split.tmp"); !os.IsNotExist(err) {
		t.Fatalf(".split.tmp не должен создаваться при no-op splitData: err=%v", err)
	}
}

type failingWriter struct {
	err error
}

func (w failingWriter) Write([]byte) (int, error) {
	return 0, w.err
}

func TestIter2DualLogWriterHomeRelativeConfigAndHeartbeatClamp(t *testing.T) {
	// 1. Ошибка записи в stderr (EPIPE / ErrClosed) НЕ должна останавливать запись в лог-файл
	logFile := filepath.Join(t.TempDir(), "logs", "agent.log")
	rw, err := newRotatingWriter(logFile, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	dw := &dualLogWriter{
		stderr: failingWriter{err: errors.New("broken pipe")},
		file:   rw,
	}
	msg := []byte("2026/12/17 16:40:00 INFO  agent alive after stderr EPIPE\n")
	if n, werr := dw.Write(msg); werr != nil || n != len(msg) {
		_ = rw.Close()
		t.Fatalf("dualLogWriter вернул ошибку из-за сломанного stderr: n=%d err=%v", n, werr)
	}
	_ = rw.Close()
	gotLog, err := os.ReadFile(logFile)
	if err != nil || string(gotLog) != string(msg) {
		t.Fatalf("лог не записался в файл при ошибке stderr: got=%q err=%v", string(gotLog), err)
	}

	// 2. Относительные пути logging.file.name и path-like agent.k6-path разрешаются от c.Home,
	// а agent.heartbeat-interval зажимается сверху до <= 15s
	home := t.TempDir()
	propsBody := strings.Join([]string{
		"agent.server-url=ws://127.0.0.1:47331/agent/ws",
		"agent.k6-path=./custom-bin/k6",
		"logging.file.name=logs/agent.log",
		"agent.heartbeat-interval=45s",
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(home, "agent.properties"), []byte(propsBody), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadConfig([]string{"--agent.home=" + home})
	if err != nil {
		t.Fatal(err)
	}
	wantK6 := filepath.Join(home, "custom-bin", "k6")
	wantLog := filepath.Join(home, "logs", "agent.log")
	if cfg.K6Path != wantK6 {
		t.Fatalf("относительный path-like K6Path: got %q, want %q", cfg.K6Path, wantK6)
	}
	if cfg.LogFile != wantLog {
		t.Fatalf("относительный LogFile: got %q, want %q", cfg.LogFile, wantLog)
	}
	if cfg.HeartbeatInterval != 15*time.Second {
		t.Fatalf("HeartbeatInterval > 15s должен зажиматься до 15s: got %v", cfg.HeartbeatInterval)
	}

	// Голое имя команды без '/' и '\' (например "k6" из PATH) НЕ должно приклеиваться к c.Home
	cfgBare, err := loadConfig([]string{
		"--agent.home=" + home,
		"--agent.k6-path=k6",
		"--agent.heartbeat-interval=8s",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfgBare.K6Path != "k6" {
		t.Fatalf("голое имя бинаря k6 должно сохраняться для поиска в PATH: got %q", cfgBare.K6Path)
	}
	if cfgBare.HeartbeatInterval != 8*time.Second {
		t.Fatalf("HeartbeatInterval <= 15s не должен изменяться: got %v", cfgBare.HeartbeatInterval)
	}
}
