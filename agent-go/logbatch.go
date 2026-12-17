package main

import (
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxLogLineRunes  = 8000
	maxLogBatchLines = 250
	maxLogBatchBytes = 512 * 1024
)

// Masker маскирует значения секретов в строках лога k6 за один проход через strings.Replacer.
type Masker struct {
	secrets []string
	rep     *strings.Replacer
}

func NewMasker(values []string) *Masker {
	seen := make(map[string]struct{}, len(values))
	var s []string
	for _, v := range values {
		if len(v) >= 3 {
			if _, ok := seen[v]; !ok {
				seen[v] = struct{}{}
				s = append(s, v)
			}
		}
	}
	sort.Slice(s, func(i, j int) bool { return len(s[i]) > len(s[j]) })
	var rep *strings.Replacer
	if len(s) > 0 {
		oldnew := make([]string, 0, len(s)*2)
		for _, sec := range s {
			oldnew = append(oldnew, sec, "******")
		}
		rep = strings.NewReplacer(oldnew...)
	}
	return &Masker{secrets: s, rep: rep}
}

func (m *Masker) Mask(line string) string {
	if m == nil || m.rep == nil || line == "" {
		return line
	}
	return m.rep.Replace(line)
}

// truncateRunes усекает UTF-8 строку до maxRunes рун без аллокации []rune.
func truncateRunes(s string, maxRunes int) string {
	if len(s) <= maxRunes {
		return s
	}
	runes := 0
	for idx := range s {
		if runes == maxRunes {
			return s[:idx] + "…"
		}
		runes++
	}
	return s
}

// LogBatcher: батчи stdout/stderr k6, отправка раз в 500 мс, лимит строк в секунду - остальное отбрасывается, а число
// отброшенных строк уходит вместе с батчем. Секреты маскируются до отправки.
type LogBatcher struct {
	runID  string
	limit  int
	masker *Masker
	emit   func(factory func(seq int64) any)

	mu           sync.Mutex
	buf          []LogLine
	dropped      int64
	totalDropped int64
	windowStart  time.Time
	used         int
	stop         chan struct{}
	done         chan struct{}
	closeOnce    sync.Once
}

func NewLogBatcher(runID string, linesPerSecond int, m *Masker, emit func(factory func(seq int64) any)) *LogBatcher {
	if linesPerSecond < 1 {
		linesPerSecond = 1
	}
	b := &LogBatcher{runID: runID, limit: linesPerSecond, masker: m, emit: emit, stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(b.done)
		t := time.NewTicker(500 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				b.Flush()
			case <-b.stop:
				return
			}
		}
	}()
	return b
}

func (b *LogBatcher) Add(stream, line string) {
	now := time.Now()
	b.mu.Lock()
	if now.Sub(b.windowStart) >= time.Second {
		b.windowStart = now
		b.used = 0
	}
	if b.used >= b.limit {
		b.dropped++
		b.totalDropped++
		b.mu.Unlock()
		return
	}
	b.used++
	b.mu.Unlock()

	masked := line
	if b.masker != nil {
		masked = b.masker.Mask(line)
	}
	masked = truncateRunes(masked, maxLogLineRunes)

	b.mu.Lock()
	b.buf = append(b.buf, LogLine{Ts: now.UnixMilli(), Stream: stream, Line: masked})
	b.mu.Unlock()
}

func (b *LogBatcher) TotalDropped() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.totalDropped
}

func (b *LogBatcher) Flush() {
	b.mu.Lock()
	if len(b.buf) == 0 && b.dropped == 0 {
		b.mu.Unlock()
		return
	}
	batch, d := b.buf, b.dropped
	b.buf, b.dropped = nil, 0
	b.mu.Unlock()
	if len(batch) == 0 {
		b.emit(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: time.Now().UnixMilli(), RunID: b.runID, Lines: []LogLine{}, Dropped: d}
		})
		return
	}
	first := true
	for start := 0; start < len(batch); {
		end := start
		chunkBytes := 0
		for end < len(batch) && end-start < maxLogBatchLines {
			lineLen := len(batch[end].Line)
			if end > start && chunkBytes+lineLen > maxLogBatchBytes {
				break
			}
			chunkBytes += lineLen
			end++
		}
		chunk := batch[start:end:end]
		dropped := int64(0)
		if first {
			dropped = d
			first = false
		}
		b.emit(func(seq int64) any {
			return LogBatch{Type: "LOG_BATCH", Seq: seq, Ts: time.Now().UnixMilli(), RunID: b.runID, Lines: chunk, Dropped: dropped}
		})
		start = end
	}
}

func (b *LogBatcher) Close() {
	b.closeOnce.Do(func() {
		close(b.stop)
		<-b.done
		b.Flush()
	})
}
