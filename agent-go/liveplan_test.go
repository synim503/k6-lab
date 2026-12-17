package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/golang/snappy"
)

func TestLivePlanServerVersioning(t *testing.T) {
	srv, err := StartLivePlanServer(`[{"name":"opA","fn":"opA","w":10}]`)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	// Клиент с версией 1 получает 204 (ничего не менялось)
	resp, err := http.Get(srv.URL + "?v=1")
	if err != nil {
		t.Fatalf("get v=1: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 for v=1, got %d", resp.StatusCode)
	}

	// Обновляем план — клиент с версией 1 получает 200 и версию 2
	if err := srv.Update(`[{"name":"opB","fn":"opB","w":25}]`); err != nil {
		t.Fatalf("update: %v", err)
	}
	resp, err = http.Get(srv.URL + "?v=1")
	if err != nil {
		t.Fatalf("get after update: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var parsed struct {
		V   int64 `json:"v"`
		Ops []struct {
			Name string  `json:"name"`
			W    float64 `json:"w"`
		} `json:"ops"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("unmarshal: %v (%s)", err, string(body))
	}
	if parsed.V != 2 || len(parsed.Ops) != 1 || parsed.Ops[0].Name != "opB" || parsed.Ops[0].W != 25 {
		t.Fatalf("unexpected payload: %s", string(body))
	}

	// С новой версией снова 204
	resp, err = http.Get(srv.URL + "?v=2")
	if err != nil {
		t.Fatalf("get v=2: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 for v=2, got %d", resp.StatusCode)
	}
}

func TestRWProxyDropsInternalSeries(t *testing.T) {
	h := nativeFromValues([]float64{0.005, 0.01}, 3)
	internalHist, err := parseWriteRequest(encodeNative([]Label{
		{"__name__", "k6_http_req_duration_seconds"},
		{"k6lab_internal", "1"},
		{"scenario", "k6lab_live"},
	}, h))
	if err != nil {
		t.Fatal(err)
	}
	realHist, err := parseWriteRequest(encodeNative([]Label{
		{"__name__", "k6_http_req_duration_seconds"},
		{"scenario", "opA"},
	}, h))
	if err != nil {
		t.Fatal(err)
	}

	in := []TimeSeries{
		{
			Labels:  []Label{{"__name__", "k6_http_reqs_total"}, {"k6lab_internal", "1"}},
			Samples: []Sample{{1, 1000}},
		},
		{
			Labels:  []Label{{"__name__", "k6_http_reqs_total"}, {"scenario", "opA"}},
			Samples: []Sample{{5, 1000}},
		},
	}
	in = append(in, internalHist...)
	in = append(in, realHist...)

	p := newRWProxyState(nil, nil)
	outClassic, conv := p.convertClassicAggregated(in)
	if conv != 1 {
		t.Fatalf("expected only 1 non-internal histogram converted in classic mode, got %d", conv)
	}
	// 1 счётчик + (len(leBounds)+3) серий для единственной боевой гистограммы
	wantClassicLen := 1 + len(leBounds) + 3
	if len(outClassic) != wantClassicLen {
		t.Fatalf("expected %d series in convertClassicAggregated, got %d", wantClassicLen, len(outClassic))
	}
	for _, s := range outClassic {
		if isInternalSeries(s.Labels) {
			t.Fatalf("internal series leaked in classic mode: %+v", s.Labels)
		}
		for _, l := range s.Labels {
			if l.Name == "__name__" && l.Value == "k6_http_req_duration_seconds_count" && s.Samples[0].Value != 2 {
				t.Fatalf("internal histogram polluted aggregated count: got %v, want 2", s.Samples[0].Value)
			}
		}
	}

	outNative := filterSeriesNative(in, nil, nil)
	if len(outNative) != 2 {
		t.Fatalf("expected 2 non-internal series in filterSeriesNative, got %d", len(outNative))
	}

	// Сквозная HTTP-проверка через StartRWProxy в classic-режиме: если батч состоит только из k6lab_internal="1", в upstream ничего не уходит
	var upstreamCalls int
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls++
		w.WriteHeader(http.StatusNoContent)
	}))
	defer up.Close()

	proxy, err := StartRWProxy(up.URL+"/api/v1/write", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	onlyInternal := encodeNative([]Label{{"__name__", "k6_http_req_duration_seconds"}, {"k6lab_internal", "1"}}, h)
	resp, err := http.Post(proxy.URL, "application/x-protobuf", bytes.NewReader(snappy.Encode(nil, onlyInternal)))
	if err != nil || resp.StatusCode != http.StatusNoContent {
		t.Fatalf("proxy post: %v %v", resp, err)
	}
	if upstreamCalls != 0 || proxy.Converted.Load() != 0 {
		t.Fatalf("internal series must not be converted or forwarded: calls=%d conv=%d", upstreamCalls, proxy.Converted.Load())
	}
}
