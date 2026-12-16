package main

import (
	"encoding/json"
	"io"
	"net/http"
	"testing"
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
	out, _ := convertSeriesAllow(in, nil, nil)
	if len(out) != 1 {
		t.Fatalf("expected 1 non-internal series in convertSeriesAllow, got %d", len(out))
	}
	outNative := filterSeriesNative(in, nil, nil)
	if len(outNative) != 1 {
		t.Fatalf("expected 1 non-internal series in filterSeriesNative, got %d", len(outNative))
	}
}
