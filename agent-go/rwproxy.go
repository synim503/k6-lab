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
	"strconv"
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
	gridMin = -112 // 2^-14 ~ 61 мкс (значения меньше попадают в первую корзину)
	gridMax = 56   // 2^7 = 128 с (больше - только в +Inf)
)

var leBounds = func() []float64 {
	out := make([]float64, 0, gridMax-gridMin+1)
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

// bucketsToClassic: накопительные счётчики для сетки le (без +Inf).
func bucketsToClassic(h NativeHistogram) []float64 {
	per := make([]float64, len(leBounds))
	per[0] += h.ZeroCount
	idx := int64(0)
	pos := 0
	for _, sp := range h.PosSpans {
		idx += int64(sp.Offset)
		for k := uint32(0); k < sp.Length && pos < len(h.PosCounts); k++ {
			c := h.PosCounts[pos]
			pos++
			// верхняя граница корзины idx: 2^(idx/2^schema) = 2^(m/8), m = idx*8/2^schema
			m := float64(idx) * 8 / math.Pow(2, float64(h.Schema))
			cell := int(math.Ceil(m-1e-9)) - gridMin
			switch {
			case cell < 0:
				cell = 0
				per[cell] += c
			case cell >= len(per):
				// выше сетки: учитывается только в +Inf (через общий count)
			default:
				per[cell] += c
			}
			idx++
		}
	}
	cum := 0.0
	for i := range per {
		cum += per[i]
		per[i] = cum
	}
	return per
}

// convertSeries заменяет native histograms классическими сериями; остальные ряды возвращает как есть (без exemplars).
// Гистограммы, которых нет в keep, отбрасываются: каждая даёт ~170 серий (сетка le), а админке нужны только перцентили
// времени итерации/операции. keep == nil - оставить все.
func convertSeries(in []TimeSeries, keep map[string]bool) (out []TimeSeries, converted int) {
	return convertSeriesAllow(in, keep, nil)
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

// convertSeriesAllow - как convertSeries, но при непустом белом списке allow в результат попадают только метрики,
// подходящие под одну из масок; остальные отбрасываются.
func convertSeriesAllow(in []TimeSeries, keep map[string]bool, allow []string) (out []TimeSeries, converted int) {
	for _, ts := range in {
		if len(ts.Histograms) == 0 {
			if len(ts.Samples) > 0 {
				if len(allow) > 0 {
					ok := false
					for _, l := range ts.Labels {
						if l.Name == "__name__" && allowed(l.Value, allow) {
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
		var base []Label
		for _, l := range ts.Labels {
			if l.Name == "__name__" {
				name = l.Value
			} else {
				base = append(base, l)
			}
		}
		if keep != nil && !keep[name] {
			continue
		}
		if len(allow) > 0 && !allowed(name, allow) {
			continue
		}
		for _, h := range ts.Histograms {
			t := h.Ts
			if t == 0 && len(ts.Samples) > 0 {
				t = ts.Samples[0].Ts
			}
			cum := bucketsToClassic(h)
			for i := range cum {
				lbl := append(append([]Label(nil), base...), Label{"__name__", name + "_bucket"}, Label{"le", leLabels[i]})
				out = append(out, TimeSeries{Labels: lbl, Samples: []Sample{{cum[i], t}}})
			}
			inf := append(append([]Label(nil), base...), Label{"__name__", name + "_bucket"}, Label{"le", "+Inf"})
			out = append(out, TimeSeries{Labels: inf, Samples: []Sample{{h.Count, t}}})
			out = append(out, TimeSeries{Labels: append(append([]Label(nil), base...), Label{"__name__", name + "_count"}), Samples: []Sample{{h.Count, t}}})
			out = append(out, TimeSeries{Labels: append(append([]Label(nil), base...), Label{"__name__", name + "_sum"}), Samples: []Sample{{h.Sum, t}}})
			converted++
		}
	}
	return out, converted
}

// filterSeriesNative фильтрует метрики и native histograms по keep и allow, сохраняя native histograms без конвертации в классические корзины.
func filterSeriesNative(in []TimeSeries, keep map[string]bool, allow []string) []TimeSeries {
	var out []TimeSeries
	for _, ts := range in {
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

// RWProxy - локальный приёмник remote write на время одного run.
type RWProxy struct {
	URL       string // куда k6 должен отправлять метрики
	classic   bool
	keep      map[string]bool
	allow     []string
	upstream  string
	headers   map[string]string
	srv       *http.Server
	client    *http.Client
	Converted atomic.Int64
	Forwarded atomic.Int64
	Failed    atomic.Int64
}

// keepHistograms - имена гистограмм, которые пересылать (пусто - все).
func StartRWProxy(upstream string, headers map[string]string, keepHistograms ...string) (*RWProxy, error) {
	u, err := url.Parse(upstream)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("некорректный URL Prometheus remote write: %q", upstream)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p := &RWProxy{upstream: upstream, classic: true, headers: headers, client: &http.Client{Timeout: 20 * time.Second}}
	if len(keepHistograms) > 0 {
		p.keep = make(map[string]bool, len(keepHistograms))
		for _, n := range keepHistograms {
			p.keep[n] = true
		}
	}
	p.URL = fmt.Sprintf("http://%s/api/v1/write", ln.Addr().String())
	mux := http.NewServeMux()
	mux.HandleFunc("/", p.handle)
	p.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = p.srv.Serve(ln) }()
	return p, nil
}

// SetClassic включает или выключает преобразование native histograms в классические серии _bucket{le} (по умолчанию true); вызывать до начала работы k6.
func (p *RWProxy) SetClassic(classic bool) {
	p.classic = classic
}

// SetAllow задаёт белый список масок метрик, которые пересылаются в Prometheus (пусто - все); вызывать до начала работы k6.
func (p *RWProxy) SetAllow(patterns []string) {
	p.allow = patterns
}

func (p *RWProxy) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = p.srv.Shutdown(ctx)
}

func (p *RWProxy) handle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	body, err := snappy.Decode(nil, raw)
	if err != nil {
		http.Error(w, "snappy: "+err.Error(), http.StatusBadRequest)
		return
	}
	series, err := parseWriteRequest(body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var out []TimeSeries
	if p.classic {
		var conv int
		out, conv = convertSeriesAllow(series, p.keep, p.allow)
		p.Converted.Add(int64(conv))
	} else {
		out = filterSeriesNative(series, p.keep, p.allow)
	}
	if len(out) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	payload := snappy.Encode(nil, encodeWriteRequest(out))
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
