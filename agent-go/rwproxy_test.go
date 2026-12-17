package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"sort"
	"testing"

	"github.com/golang/snappy"
)

// ---- помощники теста: сборка native histogram из «наблюдений» и запроса remote write

func nativeFromValues(vals []float64, schema int32) NativeHistogram {
	counts := map[int64]float64{}
	sum := 0.0
	for _, v := range vals {
		idx := int64(math.Ceil(math.Log2(v) * math.Pow(2, float64(schema))))
		counts[idx]++
		sum += v
	}
	idxs := make([]int64, 0, len(counts))
	for i := range counts {
		idxs = append(idxs, i)
	}
	sort.Slice(idxs, func(i, j int) bool { return idxs[i] < idxs[j] })
	h := NativeHistogram{Count: float64(len(vals)), Sum: sum, Schema: schema, Ts: 1000}
	// спаны: непрерывные участки индексов
	prev := int64(0)
	for i := 0; i < len(idxs); {
		j := i
		for j+1 < len(idxs) && idxs[j+1] == idxs[j]+1 {
			j++
		}
		h.PosSpans = append(h.PosSpans, BucketSpan{Offset: int32(idxs[i] - prev), Length: uint32(j - i + 1)})
		for k := i; k <= j; k++ {
			h.PosCounts = append(h.PosCounts, counts[idxs[k]])
		}
		prev = idxs[j] + 1
		i = j + 1
	}
	return h
}

func appendSint(w *pbWriter, v int64) { w.varint(uint64((v << 1) ^ (v >> 63))) }

// encodeNative кодирует TimeSeries с native histogram так же, как отправляет k6 (целые счётчики с дельтами).
func encodeNative(labels []Label, h NativeHistogram) []byte {
	var hw pbWriter
	hw.key(1, 0)
	hw.varint(uint64(h.Count))
	hw.key(3, 1)
	hw.b = binary.LittleEndian.AppendUint64(hw.b, math.Float64bits(h.Sum))
	hw.key(4, 0)
	appendSint(&hw, int64(h.Schema))
	for _, sp := range h.PosSpans {
		var sw pbWriter
		sw.key(1, 0)
		appendSint(&sw, int64(sp.Offset))
		sw.key(2, 0)
		sw.varint(uint64(sp.Length))
		hw.bytes(11, sw.b)
	}
	var dw pbWriter
	prev := int64(0)
	for _, c := range h.PosCounts {
		appendSint(&dw, int64(c)-prev)
		prev = int64(c)
	}
	hw.bytes(12, dw.b)
	hw.key(15, 0)
	hw.varint(uint64(h.Ts))

	var tw pbWriter
	for _, l := range labels {
		var lw pbWriter
		lw.str(1, l.Name)
		lw.str(2, l.Value)
		tw.bytes(1, lw.b)
	}
	tw.bytes(4, hw.b)
	var req pbWriter
	req.bytes(1, tw.b)
	return req.b
}

// quantile - как histogram_quantile для классических корзин (линейная интерполяция внутри корзины).
func quantile(q float64, cum []float64, total float64) float64 {
	rank := q * total
	prevB, prevC := 0.0, 0.0
	for i, c := range cum {
		if c >= rank {
			if c == prevC {
				return leBounds[i]
			}
			return prevB + (leBounds[i]-prevB)*(rank-prevC)/(c-prevC)
		}
		prevB, prevC = leBounds[i], c
	}
	return leBounds[len(leBounds)-1]
}

func TestNativeHistogramIsConvertedToClassicBucketsWithCorrectPercentiles(t *testing.T) {
	var vals []float64
	for i := 0; i < 900; i++ {
		vals = append(vals, 0.05+float64(i%100)*0.001) // 50..149 мс
	}
	for i := 0; i < 100; i++ {
		vals = append(vals, 1.0+float64(i)*0.02) // 1..3 с
	}
	for _, schema := range []int32{3, 2, 1} { // k6 может уменьшать схему при большом числе корзин
		h := nativeFromValues(vals, schema)
		body := encodeNative([]Label{{"__name__", "k6_op_duration_seconds"}, {"scenario", "pay"}, {"test_run_id", "7"}}, h)
		series, err := parseWriteRequest(body)
		if err != nil || len(series) != 1 || len(series[0].Histograms) != 1 {
			t.Fatalf("разбор: %v %+v", err, series)
		}
		got := series[0].Histograms[0]
		if got.Count != 1000 || got.Schema != schema || len(got.PosCounts) != len(h.PosCounts) {
			t.Fatalf("гистограмма разобрана неверно: %+v", got)
		}
		p := newRWProxyState(nil, nil)
		out, n := p.convertClassicAggregated(series)
		if n != 1 {
			t.Fatalf("n=%d", n)
		}
		cum := bucketsToClassic(got)
		for i := 1; i < len(cum); i++ {
			if cum[i] < cum[i-1] {
				t.Fatalf("накопительные счётчики должны не убывать: %v", cum)
			}
		}
		if cum[len(cum)-1] != 1000 {
			t.Fatalf("в сетке должны уместиться все наблюдения (до 128 с): %v", cum[len(cum)-1])
		}
		sorted := append([]float64(nil), vals...)
		sort.Float64s(sorted)
		for _, q := range []float64{0.5, 0.9, 0.95, 0.99} {
			want := sorted[int(q*float64(len(sorted)))-1]
			have := quantile(q, cum, 1000)
			tol := 0.12 * math.Pow(2, float64(3-schema)) // допуск растёт с укрупнением схемы
			if math.Abs(have-want)/want > tol {
				t.Errorf("schema %d: p%.0f = %.4f, ожидалось ~%.4f (допуск %.0f%%)", schema, q*100, have, want, tol*100)
			}
		}
		// состав серий: bucket x (сетка + Inf), count, sum; метки сохранены
		var buckets, count, sum int
		for _, ts := range out {
			var name string
			hasRun := false
			for _, l := range ts.Labels {
				if l.Name == "__name__" {
					name = l.Value
				}
				if l.Name == "test_run_id" && l.Value == "7" {
					hasRun = true
				}
			}
			if !hasRun {
				t.Fatalf("потеряна метка test_run_id: %+v", ts.Labels)
			}
			switch name {
			case "k6_op_duration_seconds_bucket":
				buckets++
			case "k6_op_duration_seconds_count":
				count++
			case "k6_op_duration_seconds_sum":
				sum++
			}
		}
		if buckets != len(leBounds)+1 || count != 1 || sum != 1 {
			t.Fatalf("серии: bucket=%d count=%d sum=%d", buckets, count, sum)
		}
	}
}

func TestProxyConvertsAndForwardsWithHeadersAndPassesPlainSeriesThrough(t *testing.T) {
	var gotBody []byte
	var gotAuth, gotVer, gotEnc string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotVer, gotEnc = r.Header.Get("Authorization"), r.Header.Get("X-Prometheus-Remote-Write-Version"), r.Header.Get("Content-Encoding")
		raw, _ := io.ReadAll(r.Body)
		gotBody, _ = snappy.Decode(nil, raw)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer up.Close()
	proxy, err := StartRWProxy(up.URL+"/api/v1/write", map[string]string{"Authorization": "Bearer secret"})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	h := nativeFromValues([]float64{0.01, 0.02, 0.5}, 3)
	body := encodeNative([]Label{{"__name__", "k6_http_req_duration_seconds"}, {"test_run_id", "1"}}, h)
	// плюс обычный счётчик в том же запросе
	var plain pbWriter
	var ts pbWriter
	for _, l := range []Label{{"__name__", "k6_iterations_total"}, {"test_run_id", "1"}} {
		var lw pbWriter
		lw.str(1, l.Name)
		lw.str(2, l.Value)
		ts.bytes(1, lw.b)
	}
	var sw pbWriter
	sw.key(1, 1)
	sw.b = binary.LittleEndian.AppendUint64(sw.b, math.Float64bits(42))
	sw.key(2, 0)
	sw.varint(1000)
	ts.bytes(2, sw.b)
	plain.bytes(1, ts.b)
	body = append(body, plain.b...)

	req, _ := http.NewRequest(http.MethodPost, proxy.URL, bytes.NewReader(snappy.Encode(nil, body)))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusNoContent {
		t.Fatalf("ответ приёмника: %v %v", resp, err)
	}
	if gotAuth != "Bearer secret" || gotVer != "0.1.0" || gotEnc != "snappy" {
		t.Fatalf("заголовки: %q %q %q", gotAuth, gotVer, gotEnc)
	}
	series, err := parseWriteRequest(gotBody)
	if err != nil {
		t.Fatal(err)
	}
	var names = map[string]int{}
	for _, s := range series {
		if len(s.Histograms) != 0 {
			t.Fatal("в Prometheus не должны уходить native histograms")
		}
		for _, l := range s.Labels {
			if l.Name == "__name__" {
				names[l.Value]++
			}
		}
	}
	if names["k6_http_req_duration_seconds_bucket"] != len(leBounds)+1 || names["k6_http_req_duration_seconds_count"] != 1 || names["k6_iterations_total"] != 1 {
		t.Fatalf("состав серий: %v", names)
	}
	if proxy.Converted.Load() != 1 || proxy.Forwarded.Load() != 1 {
		t.Fatalf("счётчики: %d %d", proxy.Converted.Load(), proxy.Forwarded.Load())
	}
	// метки отсортированы (требование Prometheus)
	for _, s := range series {
		for i := 1; i < len(s.Labels); i++ {
			if s.Labels[i-1].Name > s.Labels[i].Name {
				t.Fatalf("метки не отсортированы: %v", s.Labels)
			}
		}
	}
}

func TestProxyPropagatesUpstreamErrors(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "out of order sample", http.StatusBadRequest)
	}))
	defer up.Close()
	proxy, _ := StartRWProxy(up.URL, nil)
	defer proxy.Close()
	body := encodeNative([]Label{{"__name__", "m"}}, nativeFromValues([]float64{0.1}, 3))
	resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(snappy.Encode(nil, body)))
	if err != nil || resp.StatusCode != http.StatusBadRequest || proxy.Failed.Load() != 1 {
		t.Fatalf("%v %v %d", resp, err, proxy.Failed.Load())
	}
	// мусор вместо snappy - 400, а не паника
	resp, _ = http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader([]byte("не snappy")))
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatal(resp.StatusCode)
	}
}

func TestProxyAggregatesHighCardinalityK6HistogramsAcrossPushesAndBatches(t *testing.T) {
	var batches [][]TimeSeries
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		dec, err := snappy.Decode(nil, raw)
		if err != nil {
			t.Fatalf("snappy decode: %v", err)
		}
		ts, err := parseWriteRequest(dec)
		if err != nil {
			t.Fatalf("parseWriteRequest: %v", err)
		}
		batches = append(batches, ts)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer up.Close()

	proxy, err := StartRWProxy(up.URL+"/api/v1/write", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	// 600 тенантов (590 успешных + 10 неуспешных) с динамическими метками name, url, tenant и status.
	// Без агрегации один генератор отправлял бы 600 * 172 = 103 200 серий (на 7 генераторах > 720 000 -> HTTP 422 в VictoriaMetrics).
	sendBatch := func(fromTenant, toTenant int, obsPerTenant int, tsMs int64) {
		var body []byte
		for i := fromTenant; i < toTenant; i++ {
			var vals []float64
			for k := 0; k < obsPerTenant; k++ {
				vals = append(vals, 0.04+float64(k%10)*0.01)
			}
			h := nativeFromValues(vals, 3)
			h.Ts = tsMs
			exp := "true"
			st := "200"
			if i >= 590 {
				exp = "false"
				st = "500"
			}
			tID := string(rune('A'+(i%26))) + "-" + string(rune('0'+(i/100))) + string(rune('0'+((i/10)%10))) + string(rune('0'+(i%10)))
			lbls := []Label{
				{"__name__", "k6_http_req_duration_seconds"},
				{"expected_response", exp},
				{"generator", "gen-1"},
				{"method", "POST"},
				{"name", "https://api.local/v1/tenant/" + tID},
				{"scenario", "st_send"},
				{"status", st},
				{"tenant", tID},
				{"test_run_id", "129"},
			}
			body = append(body, encodeNative(lbls, h)...)
		}
		resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(snappy.Encode(nil, body)))
		if err != nil || resp.StatusCode != http.StatusNoContent {
			t.Fatalf("push failed: %v %v", resp, err)
		}
	}

	// Push 1 (t=5000): все 600 тенантов по 2 запроса (1180 ok + 20 fail = 1200)
	sendBatch(0, 600, 2, 5000)
	// Push 2 (t=10000), разбитый k6 на два отдельных HTTP POST с одинаковым timestamp=10000 (кумулятивно по 5 запросов = +3 дельты)
	sendBatch(0, 300, 5, 10000)
	sendBatch(300, 600, 5, 10000)

	if len(batches) != 3 {
		t.Fatalf("ожидалось 3 пересланных батча, получено %d", len(batches))
	}
	// В первом батче ровно 2 набора классических гистограмм (expected_response=true и false): 2 * (len(leBounds)+3) = 344 серии вместо 103 200!
	wantPerGroup := len(leBounds) + 3
	if len(batches[0]) != 2*wantPerGroup {
		t.Fatalf("ожидалось %d агрегированных серий вместо 103200, получено %d", 2*wantPerGroup, len(batches[0]))
	}

	// Проверяем кумулятивные счётчики _count и строгое возрастание timestamp между двумя чанками одного тика t=10000
	countOf := func(batch []TimeSeries, expResp string) (val float64, ts int64) {
		for _, s := range batch {
			isCount := false
			matchExp := false
			for _, l := range s.Labels {
				if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" {
					isCount = true
				}
				if l.Name == "expected_response" && l.Value == expResp {
					matchExp = true
				}
				if l.Name == "tenant" || l.Name == "name" || l.Name == "status" {
					t.Fatalf("высококардинальная метка %s не должна попадать в классические корзины: %v", l.Name, s.Labels)
				}
			}
			if isCount && matchExp {
				return s.Samples[0].Value, s.Samples[0].Ts
			}
		}
		t.Fatalf("не найден _count для expected_response=%s", expResp)
		return 0, 0
	}

	ok1, ts1 := countOf(batches[0], "true")
	fail1, _ := countOf(batches[0], "false")
	if ok1 != 590*2 || fail1 != 10*2 || ts1 != 5000 {
		t.Fatalf("push 1: ok=%v fail=%v ts=%d", ok1, fail1, ts1)
	}
	ok2a, ts2a := countOf(batches[1], "true") // тенанты 0..299 обновились до 5 (+3*300 = +900 -> 1180+900 = 2080)
	ok2b, ts2b := countOf(batches[2], "true") // тенанты 300..589 обновились до 5 (+3*290 = +870 -> 2080+870 = 2950 = 590*5)
	fail2b, _ := countOf(batches[2], "false") // тенанты 590..599 обновились до 5 (10*5 = 50)
	if ok2a != 2080 || ok2b != 590*5 || fail2b != 10*5 {
		t.Fatalf("push 2 cumulative counts: ok2a=%v ok2b=%v fail2b=%v", ok2a, ok2b, fail2b)
	}
	if !(ts2a == 10000 && ts2b == 10001) {
		t.Fatalf("ожидались строго монотонные timestamps 10000 и 10001 без дублей, получено %d и %d", ts2a, ts2b)
	}
}
