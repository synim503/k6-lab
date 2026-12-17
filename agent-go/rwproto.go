package main

import (
	"encoding/binary"
	"errors"
	"math"
	"sort"
	"sync"

	"github.com/golang/snappy"
)

// Минимальный разбор и сборка Prometheus remote write (prompb.WriteRequest) без внешних зависимостей: нужны только метки,
// сэмплы и native histograms. Остальные поля (metadata, exemplars) пропускаются.

type Label struct{ Name, Value string }

type Sample struct {
	Value float64
	Ts    int64
}

type BucketSpan struct {
	Offset int32
	Length uint32
}

// NativeHistogram - exponential histogram Prometheus (целочисленный или float).
type NativeHistogram struct {
	Count         float64
	Sum           float64
	Schema        int32
	ZeroThreshold float64
	ZeroCount     float64
	PosSpans      []BucketSpan
	PosCounts     []float64 // абсолютные значения корзин (дельты уже развёрнуты)
	Ts            int64
	Raw           []byte // исходное protobuf-тело гистограммы для прозрачной пересылки в NATIVE-режиме
}

type TimeSeries struct {
	Labels     []Label
	Samples    []Sample
	Histograms []NativeHistogram
}

var errProto = errors.New("некорректный protobuf")

type pbReader struct {
	b []byte
	i int
}

func (r *pbReader) eof() bool { return r.i >= len(r.b) }

func (r *pbReader) varint() (uint64, error) {
	v, n := binary.Uvarint(r.b[r.i:])
	if n <= 0 {
		return 0, errProto
	}
	r.i += n
	return v, nil
}

func (r *pbReader) fixed64() (float64, error) {
	if r.i+8 > len(r.b) {
		return 0, errProto
	}
	v := math.Float64frombits(binary.LittleEndian.Uint64(r.b[r.i:]))
	r.i += 8
	return v, nil
}

func (r *pbReader) bytes() ([]byte, error) {
	n, err := r.varint()
	if err != nil || r.i+int(n) > len(r.b) || n > uint64(len(r.b)) {
		return nil, errProto
	}
	out := r.b[r.i : r.i+int(n)]
	r.i += int(n)
	return out, nil
}

func (r *pbReader) skip(wire uint64) error {
	switch wire {
	case 0:
		_, err := r.varint()
		return err
	case 1:
		r.i += 8
	case 2:
		_, err := r.bytes()
		return err
	case 5:
		r.i += 4
	default:
		return errProto
	}
	if r.i > len(r.b) {
		return errProto
	}
	return nil
}

func zigzag(v uint64) int64 { return int64(v>>1) ^ -int64(v&1) }

// parseWriteRequest разбирает несжатое тело remote write (с копированием Raw гистограмм).
func parseWriteRequest(b []byte) ([]TimeSeries, error) {
	return parseWriteRequestOpts(b, true)
}

// parseWriteRequestOpts разбирает несжатое тело remote write; при copyRawHist=false пропускает аллокацию h.Raw (для classic-режима).
func parseWriteRequestOpts(b []byte, copyRawHist bool) ([]TimeSeries, error) {
	var nSeries int
	{
		sc := pbReader{b: b}
		for !sc.eof() {
			key, err := sc.varint()
			if err != nil {
				return nil, err
			}
			field, wire := key>>3, key&7
			if field == 1 && wire == 2 {
				nSeries++
			}
			if err := sc.skip(wire); err != nil {
				return nil, err
			}
		}
	}
	var out []TimeSeries
	if nSeries > 0 {
		out = make([]TimeSeries, 0, nSeries)
	}
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return nil, err
		}
		field, wire := key>>3, key&7
		if field == 1 && wire == 2 {
			body, err := r.bytes()
			if err != nil {
				return nil, err
			}
			ts, err := parseTimeSeriesOpts(body, copyRawHist)
			if err != nil {
				return nil, err
			}
			out = append(out, ts)
			continue
		}
		if err := r.skip(wire); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func parseTimeSeries(b []byte) (TimeSeries, error) {
	return parseTimeSeriesOpts(b, true)
}

func parseTimeSeriesOpts(b []byte, copyRawHist bool) (TimeSeries, error) {
	var ts TimeSeries
	var nLabels, nSamples, nHists int
	{
		sc := pbReader{b: b}
		for !sc.eof() {
			key, err := sc.varint()
			if err != nil {
				return ts, err
			}
			field, wire := key>>3, key&7
			if wire == 2 {
				switch field {
				case 1:
					nLabels++
				case 2:
					nSamples++
				case 4:
					nHists++
				}
			}
			if err := sc.skip(wire); err != nil {
				return ts, err
			}
		}
	}
	if nLabels > 0 {
		ts.Labels = make([]Label, 0, nLabels)
	}
	if nSamples > 0 {
		ts.Samples = make([]Sample, 0, nSamples)
	}
	if nHists > 0 {
		ts.Histograms = make([]NativeHistogram, 0, nHists)
	}
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return ts, err
		}
		field, wire := key>>3, key&7
		if wire != 2 || (field != 1 && field != 2 && field != 4) {
			if err := r.skip(wire); err != nil {
				return ts, err
			}
			continue
		}
		body, err := r.bytes()
		if err != nil {
			return ts, err
		}
		switch field {
		case 1:
			l, err := parseLabel(body)
			if err != nil {
				return ts, err
			}
			ts.Labels = append(ts.Labels, l)
		case 2:
			s, err := parseSample(body)
			if err != nil {
				return ts, err
			}
			ts.Samples = append(ts.Samples, s)
		case 4:
			h, err := parseHistogram(body)
			if err != nil {
				return ts, err
			}
			if copyRawHist {
				h.Raw = append([]byte(nil), body...)
			}
			ts.Histograms = append(ts.Histograms, h)
		}
	}
	return ts, nil
}

func parseLabel(b []byte) (Label, error) {
	var l Label
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return l, err
		}
		field, wire := key>>3, key&7
		if wire == 2 && (field == 1 || field == 2) {
			s, err := r.bytes()
			if err != nil {
				return l, err
			}
			if field == 1 {
				l.Name = string(s)
			} else {
				l.Value = string(s)
			}
			continue
		}
		if err := r.skip(wire); err != nil {
			return l, err
		}
	}
	return l, nil
}

func parseSample(b []byte) (Sample, error) {
	var s Sample
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return s, err
		}
		field, wire := key>>3, key&7
		switch {
		case field == 1 && wire == 1:
			if s.Value, err = r.fixed64(); err != nil {
				return s, err
			}
		case field == 2 && wire == 0:
			v, err := r.varint()
			if err != nil {
				return s, err
			}
			s.Ts = int64(v)
		default:
			if err := r.skip(wire); err != nil {
				return s, err
			}
		}
	}
	return s, nil
}

func parseSpan(b []byte) (BucketSpan, error) {
	var sp BucketSpan
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return sp, err
		}
		field, wire := key>>3, key&7
		if wire == 0 && (field == 1 || field == 2) {
			v, err := r.varint()
			if err != nil {
				return sp, err
			}
			if field == 1 {
				sp.Offset = int32(zigzag(v))
			} else {
				sp.Length = uint32(v)
			}
			continue
		}
		if err := r.skip(wire); err != nil {
			return sp, err
		}
	}
	return sp, nil
}

// readSints читает repeated sint64: упакованно (wire 2) либо по одному (wire 0).
func readSints(r *pbReader, wire uint64, dst *[]int64) error {
	if wire == 0 {
		v, err := r.varint()
		*dst = append(*dst, zigzag(v))
		return err
	}
	body, err := r.bytes()
	if err != nil {
		return err
	}
	pr := &pbReader{b: body}
	for !pr.eof() {
		v, err := pr.varint()
		if err != nil {
			return err
		}
		*dst = append(*dst, zigzag(v))
	}
	return nil
}

func readDoubles(r *pbReader, wire uint64, dst *[]float64) error {
	if wire == 1 {
		v, err := r.fixed64()
		*dst = append(*dst, v)
		return err
	}
	body, err := r.bytes()
	if err != nil {
		return err
	}
	pr := &pbReader{b: body}
	for !pr.eof() {
		v, err := pr.fixed64()
		if err != nil {
			return err
		}
		*dst = append(*dst, v)
	}
	return nil
}

func parseHistogram(b []byte) (NativeHistogram, error) {
	var h NativeHistogram
	var posDeltas []int64
	var posFloat []float64
	r := &pbReader{b: b}
	for !r.eof() {
		key, err := r.varint()
		if err != nil {
			return h, err
		}
		field, wire := key>>3, key&7
		switch {
		case field == 1 && wire == 0: // count_int
			v, err := r.varint()
			if err != nil {
				return h, err
			}
			h.Count = float64(v)
		case field == 2 && wire == 1: // count_float
			if h.Count, err = r.fixed64(); err != nil {
				return h, err
			}
		case field == 3 && wire == 1:
			if h.Sum, err = r.fixed64(); err != nil {
				return h, err
			}
		case field == 4 && wire == 0:
			v, err := r.varint()
			if err != nil {
				return h, err
			}
			h.Schema = int32(zigzag(v))
		case field == 5 && wire == 1:
			if h.ZeroThreshold, err = r.fixed64(); err != nil {
				return h, err
			}
		case field == 6 && wire == 0: // zero_count_int
			v, err := r.varint()
			if err != nil {
				return h, err
			}
			h.ZeroCount = float64(v)
		case field == 7 && wire == 1: // zero_count_float
			if h.ZeroCount, err = r.fixed64(); err != nil {
				return h, err
			}
		case field == 11 && wire == 2: // positive_spans
			body, err := r.bytes()
			if err != nil {
				return h, err
			}
			sp, err := parseSpan(body)
			if err != nil {
				return h, err
			}
			h.PosSpans = append(h.PosSpans, sp)
		case field == 12 && (wire == 2 || wire == 0): // positive_deltas
			if err := readSints(r, wire, &posDeltas); err != nil {
				return h, err
			}
		case field == 13 && (wire == 2 || wire == 1): // positive_counts
			if err := readDoubles(r, wire, &posFloat); err != nil {
				return h, err
			}
		case field == 15 && wire == 0:
			v, err := r.varint()
			if err != nil {
				return h, err
			}
			h.Ts = int64(v)
		default: // отрицательные корзины, reset_hint, custom_values - для задержек не нужны
			if err := r.skip(wire); err != nil {
				return h, err
			}
		}
	}
	if len(posFloat) > 0 {
		h.PosCounts = posFloat
	} else if len(posDeltas) > 0 {
		h.PosCounts = make([]float64, 0, len(posDeltas))
		var cur int64
		for _, d := range posDeltas {
			cur += d
			h.PosCounts = append(h.PosCounts, float64(cur))
		}
	}
	return h, nil
}

// ---- сборка запроса (метки + сэмплы)

type pbWriter struct{ b []byte }

func (w *pbWriter) reset()                 { w.b = w.b[:0] }
func (w *pbWriter) varint(v uint64)        { w.b = binary.AppendUvarint(w.b, v) }
func (w *pbWriter) key(field, wire uint64) { w.varint(field<<3 | wire) }
func (w *pbWriter) bytes(field uint64, p []byte) {
	w.key(field, 2)
	w.varint(uint64(len(p)))
	w.b = append(w.b, p...)
}
func (w *pbWriter) str(field uint64, s string) {
	w.key(field, 2)
	w.varint(uint64(len(s)))
	w.b = append(w.b, s...)
}

type encScratch struct {
	out    pbWriter
	ts     pbWriter
	sub    pbWriter
	hist   pbWriter
	labels []Label
}

var encScratchPool = sync.Pool{
	New: func() any {
		return &encScratch{}
	},
}

func releaseEncScratch(sc *encScratch) {
	if cap(sc.out.b) > 16<<20 {
		sc.out.b = nil
	} else {
		sc.out.reset()
	}
	if cap(sc.ts.b) > 4<<20 {
		sc.ts.b = nil
	} else {
		sc.ts.reset()
	}
	if cap(sc.sub.b) > 1<<20 {
		sc.sub.b = nil
	} else {
		sc.sub.reset()
	}
	if cap(sc.hist.b) > 1<<20 {
		sc.hist.b = nil
	} else {
		sc.hist.reset()
	}
	clear(sc.labels)
	if cap(sc.labels) > 256 {
		sc.labels = nil
	} else {
		sc.labels = sc.labels[:0]
	}
	encScratchPool.Put(sc)
}

func isLabelsSorted(labels []Label) bool {
	for i := 1; i < len(labels); i++ {
		if labels[i-1].Name > labels[i].Name {
			return false
		}
	}
	return true
}

func encodeHistogramInto(hw, sub *pbWriter, h NativeHistogram) {
	hw.reset()
	if h.Count == math.Trunc(h.Count) && h.Count >= 0 {
		hw.key(1, 0)
		hw.varint(uint64(h.Count))
	} else {
		hw.key(2, 1)
		hw.b = binary.LittleEndian.AppendUint64(hw.b, math.Float64bits(h.Count))
	}
	hw.key(3, 1)
	hw.b = binary.LittleEndian.AppendUint64(hw.b, math.Float64bits(h.Sum))
	hw.key(4, 0)
	hw.varint(uint64((int64(h.Schema) << 1) ^ (int64(h.Schema) >> 63)))
	if h.ZeroThreshold != 0 {
		hw.key(5, 1)
		hw.b = binary.LittleEndian.AppendUint64(hw.b, math.Float64bits(h.ZeroThreshold))
	}
	if h.ZeroCount != 0 {
		if h.ZeroCount == math.Trunc(h.ZeroCount) && h.ZeroCount >= 0 {
			hw.key(6, 0)
			hw.varint(uint64(h.ZeroCount))
		} else {
			hw.key(7, 1)
			hw.b = binary.LittleEndian.AppendUint64(hw.b, math.Float64bits(h.ZeroCount))
		}
	}
	for _, sp := range h.PosSpans {
		sub.reset()
		sub.key(1, 0)
		sub.varint(uint64((int64(sp.Offset) << 1) ^ (int64(sp.Offset) >> 63)))
		sub.key(2, 0)
		sub.varint(uint64(sp.Length))
		hw.bytes(11, sub.b)
	}
	if len(h.PosCounts) > 0 {
		sub.reset()
		for _, c := range h.PosCounts {
			sub.b = binary.LittleEndian.AppendUint64(sub.b, math.Float64bits(c))
		}
		hw.bytes(13, sub.b)
	}
	hw.key(15, 0)
	hw.varint(uint64(h.Ts))
}

func encodeHistogram(h NativeHistogram) []byte {
	var hw, sub pbWriter
	encodeHistogramInto(&hw, &sub, h)
	return hw.b
}

func encodeWriteRequestInto(sc *encScratch, series []TimeSeries) {
	sc.out.reset()
	for _, ts := range series {
		sc.ts.reset()
		labels := ts.Labels
		if !isLabelsSorted(labels) {
			sc.labels = append(sc.labels[:0], labels...)
			sort.Slice(sc.labels, func(i, j int) bool { return sc.labels[i].Name < sc.labels[j].Name }) // Prometheus требует отсортированные метки
			labels = sc.labels
		}
		for _, l := range labels {
			sc.sub.reset()
			sc.sub.str(1, l.Name)
			sc.sub.str(2, l.Value)
			sc.ts.bytes(1, sc.sub.b)
		}
		for _, s := range ts.Samples {
			sc.sub.reset()
			sc.sub.key(1, 1)
			sc.sub.b = binary.LittleEndian.AppendUint64(sc.sub.b, math.Float64bits(s.Value))
			sc.sub.key(2, 0)
			sc.sub.varint(uint64(s.Ts))
			sc.ts.bytes(2, sc.sub.b)
		}
		for _, h := range ts.Histograms {
			if len(h.Raw) > 0 {
				sc.ts.bytes(4, h.Raw)
			} else {
				encodeHistogramInto(&sc.hist, &sc.sub, h)
				sc.ts.bytes(4, sc.hist.b)
			}
		}
		sc.out.bytes(1, sc.ts.b)
	}
}

func encodeWriteRequest(series []TimeSeries) []byte {
	sc := encScratchPool.Get().(*encScratch)
	defer releaseEncScratch(sc)
	encodeWriteRequestInto(sc, series)
	return append([]byte(nil), sc.out.b...)
}

func encodeSnappyWriteRequest(series []TimeSeries) []byte {
	return encodeSnappyWriteRequestTo(nil, series)
}

func encodeSnappyWriteRequestTo(dst []byte, series []TimeSeries) []byte {
	sc := encScratchPool.Get().(*encScratch)
	defer releaseEncScratch(sc)
	encodeWriteRequestInto(sc, series)
	maxLen := snappy.MaxEncodedLen(len(sc.out.b))
	if maxLen > 0 {
		if cap(dst) < maxLen {
			dst = make([]byte, maxLen)
		} else {
			dst = dst[:maxLen]
		}
	}
	return snappy.Encode(dst, sc.out.b)
}
