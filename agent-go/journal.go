package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	journalIOBufSize    = 64 * 1024
	maxJournalLineSize  = 32 << 20 // защита от повреждения файла: строка > 32 МБ дренируется без OOM
	spanBucketBytes     = 64 * 1024
	metaSaveMinEvents   = 64
	metaSaveMinInterval = 5 * time.Second
)

type seqSpan struct {
	maxSeq         int64
	bytes          int64
	droppableBytes int64
}

// Journal - дисковый журнал событий (JSON на строку): события удаляются после ACK сервера. seq монотонный и переживает
// рестарт. При переполнении сначала вытесняются старейшие LOG_BATCH, затем старейшие K6_STATUS с гистерезисом до 0.75*maxBytes;
// остальные события не вытесняются никогда.
type Journal struct {
	mu             sync.Mutex
	file           string
	meta           string
	id             string
	idSynced       bool
	maxBytes       int64
	lastSeq        int64
	acked          int64
	lastCompactAck int64
	ackedBytes     int64
	droppableBytes int64
	droppedInMem   int64
	spans          []seqSpan
	compactGen     uint64
	compactions    int64
	lastMetaSave   time.Time
	lastMetaAck    int64
	out            *os.File
	size           int64
}

type journalHeader struct {
	Seq   int64  `json:"seq"`
	Type  string `json:"type"`
	RunID string `json:"runId"`
}

func newJournalID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err == nil {
		return hex.EncodeToString(raw[:])
	}
	return fmt.Sprintf("%016x%016x", time.Now().UnixNano(), int64(os.Getpid()))
}

func isDroppableEventType(typ string) bool {
	return typ == "LOG_BATCH" || typ == "K6_STATUS"
}

func eventTypeOf(ev any, raw []byte) string {
	switch v := ev.(type) {
	case LogBatch:
		return v.Type
	case *LogBatch:
		if v != nil {
			return v.Type
		}
	case K6Status:
		return v.Type
	case *K6Status:
		if v != nil {
			return v.Type
		}
	case Status:
		return v.Type
	case *Status:
		if v != nil {
			return v.Type
		}
	case Prepared:
		return v.Type
	case *Prepared:
		if v != nil {
			return v.Type
		}
	case PrepareFailed:
		return v.Type
	case *PrepareFailed:
		if v != nil {
			return v.Type
		}
	case Summary:
		return v.Type
	case *Summary:
		if v != nil {
			return v.Type
		}
	case Exit:
		return v.Type
	case *Exit:
		if v != nil {
			return v.Type
		}
	}
	if len(raw) > 0 {
		var h journalHeader
		if json.Unmarshal(raw, &h) == nil {
			return h.Type
		}
	}
	return ""
}

func OpenJournal(dir string, maxBytes int64) (*Journal, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	j := &Journal{
		file:       filepath.Join(dir, "journal.jsonl"),
		meta:       filepath.Join(dir, "journal.meta"),
		maxBytes:   maxBytes,
		compactGen: 1,
	}
	j.loadMeta()
	return j, nil
}

func NewJournal(dir string, maxBytes int64) (*Journal, error) {
	return OpenJournal(dir, maxBytes)
}

func (j *Journal) ID() string {
	if j == nil {
		return ""
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.idSynced {
		j.saveMeta(true)
	}
	return j.id
}

func (j *Journal) minOverflowReclaimBytes() int64 {
	minReclaim := j.maxBytes / 16
	if minReclaim < 1<<20 {
		minReclaim = 1 << 20
	}
	if quarter := j.maxBytes / 4; quarter > 0 && minReclaim > quarter {
		minReclaim = quarter
	}
	if minReclaim < 1 {
		minReclaim = 1
	}
	return minReclaim
}

func (j *Journal) recordSpanLocked(seq, sz, dropSz int64) {
	if n := len(j.spans); n > 0 && j.spans[n-1].bytes < spanBucketBytes {
		j.spans[n-1].maxSeq = seq
		j.spans[n-1].bytes += sz
		j.spans[n-1].droppableBytes += dropSz
		return
	}
	j.spans = append(j.spans, seqSpan{maxSeq: seq, bytes: sz, droppableBytes: dropSz})
}

func (j *Journal) advanceSpansAckLocked(acked int64) {
	cut := 0
	for cut < len(j.spans) && j.spans[cut].maxSeq <= acked {
		j.ackedBytes += j.spans[cut].bytes
		j.droppableBytes -= j.spans[cut].droppableBytes
		cut++
	}
	if j.droppableBytes < 0 {
		j.droppableBytes = 0
	}
	if cut > 0 {
		copy(j.spans, j.spans[cut:])
		j.spans = j.spans[:len(j.spans)-cut]
	}
}

func (j *Journal) loadMeta() {
	metaExisted := false
	hasSavedID := false
	if b, err := os.ReadFile(j.meta); err == nil {
		metaExisted = true
		parts := strings.Split(strings.TrimSpace(string(b)), ",")
		if len(parts) > 0 {
			j.lastSeq, _ = strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
		}
		if len(parts) > 1 {
			j.acked, _ = strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		}
		if len(parts) > 2 {
			if id := strings.TrimSpace(parts[2]); id != "" {
				j.id = id
				hasSavedID = true
				j.idSynced = true
			}
		}
	}
	if j.id == "" {
		j.id = newJournalID()
	}
	if st, err := os.Stat(j.file); err == nil {
		j.size = st.Size()
		if j.size > 0 {
			if f, oerr := os.OpenFile(j.file, os.O_RDWR, 0o644); oerr == nil {
				newSize, altered := healJournalTailLocked(f, j.size)
				j.size = newSize
				if altered {
					j.compactGen++
				}
				_ = f.Close()
			}
		}
	}
	// Восстанавливаем lastSeq из максимального seq в journal.jsonl (так как Append не делает fsync на journal.meta);
	// если journal.jsonl пуст после усечения/компакции, используется значение из journal.meta.
	_ = streamJournalFile(j.file, func(raw []byte, h journalHeader) bool {
		if h.Seq > j.lastSeq {
			j.lastSeq = h.Seq
		}
		sz := int64(len(raw)) + 1
		if h.Seq <= j.acked {
			j.ackedBytes += sz
		} else {
			var dropSz int64
			if isDroppableEventType(h.Type) {
				dropSz = sz
				j.droppableBytes += sz
			}
			j.recordSpanLocked(h.Seq, sz, dropSz)
		}
		return true
	})
	if j.acked > j.lastSeq {
		j.acked = j.lastSeq
	}
	j.lastCompactAck = j.acked
	j.lastMetaAck = j.acked
	if metaExisted && !hasSavedID {
		j.saveMeta(true)
	}
}

func writeFileOpts(path string, data []byte, perm os.FileMode, syncDisk bool) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if syncDisk {
		if err := f.Sync(); err != nil {
			_ = f.Close()
			_ = os.Remove(tmp)
			return err
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	return writeFileOpts(path, data, perm, true)
}

func (j *Journal) saveMeta(syncDisk bool) bool {
	if j.id == "" {
		j.id = newJournalID()
	}
	if err := writeFileOpts(j.meta, []byte(fmt.Sprintf("%d,%d,%s", j.lastSeq, j.acked, j.id)), 0o644, syncDisk); err != nil {
		logf("Не удалось записать meta журнала: %v", err)
		return false
	}
	if syncDisk {
		j.idSynced = true
	}
	j.lastMetaSave = time.Now()
	j.lastMetaAck = j.acked
	return true
}

func (j *Journal) saveMetaThrottledLocked() {
	now := time.Now()
	if j.lastMetaSave.IsZero() || j.acked-j.lastMetaAck >= metaSaveMinEvents || now.Sub(j.lastMetaSave) >= metaSaveMinInterval {
		j.saveMeta(false)
	}
}

// healJournalTailLocked проверяет завершающий '\n' в непустом journal.jsonl: если хвост оборван после ENOSPC/SIGKILL,
// усекает неполный фрагмент до последнего '\n' (либо дописывает '\n', если последняя строка — валидная запись JSON),
// исключая склейку следующей записи с повреждённым хвостом. Возвращает обновлённый размер и флаг модификации файла.
func healJournalTailLocked(f *os.File, size int64) (int64, bool) {
	if size <= 0 {
		return 0, false
	}
	var last [1]byte
	if _, err := f.ReadAt(last[:], size-1); err == nil && last[0] == '\n' {
		_, _ = f.Seek(size, io.SeekStart)
		return size, false
	}
	const scanChunk = 8192
	var buf [scanChunk]byte
	lastNL := int64(-1)
	for pos := size; pos > 0 && lastNL < 0; {
		step := int64(scanChunk)
		if pos < step {
			step = pos
		}
		pos -= step
		n, err := f.ReadAt(buf[:step], pos)
		if n <= 0 {
			if err != nil {
				break
			}
			continue
		}
		if idx := bytes.LastIndexByte(buf[:n], '\n'); idx >= 0 {
			lastNL = pos + int64(idx)
			break
		}
	}
	lineStart := lastNL + 1
	tailLen := size - lineStart
	if tailLen > 0 && tailLen <= maxJournalLineSize {
		tail := make([]byte, tailLen)
		if n, err := f.ReadAt(tail, lineStart); err == nil && int64(n) == tailLen {
			var h journalHeader
			if json.Unmarshal(bytes.TrimSpace(tail), &h) == nil && h.Seq > 0 {
				if _, werr := f.WriteAt([]byte{'\n'}, size); werr == nil {
					size++
					_, _ = f.Seek(size, io.SeekStart)
					return size, true
				}
			}
		}
	}
	altered := false
	if err := f.Truncate(lineStart); err == nil {
		altered = size != lineStart
		size = lineStart
	}
	_, _ = f.Seek(size, io.SeekStart)
	return size, altered
}

func (j *Journal) ensureOutLocked() (*os.File, error) {
	if j.out != nil {
		return j.out, nil
	}
	f, err := os.OpenFile(j.file, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	if end, serr := f.Seek(0, io.SeekEnd); serr == nil {
		j.size = end
	} else if st, stErr := f.Stat(); stErr == nil {
		j.size = st.Size()
	}
	if j.size > 0 {
		newSize, altered := healJournalTailLocked(f, j.size)
		j.size = newSize
		if altered {
			j.compactGen++
		}
	}
	j.out = f
	return f, nil
}

func (j *Journal) closeOutLocked() {
	if j.out != nil {
		_ = j.out.Close()
		j.out = nil
	}
}

// Close закрывает дескриптор journal.jsonl и синхронно сохраняет journal.meta на диск.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.closeOutLocked()
	j.saveMeta(true)
	return nil
}

// Append создаёт событие со следующим seq, дописывает его в открытый дескриптор journal.jsonl (без fsync journal.meta) и возвращает JSON.
func (j *Journal) Append(factory func(seq int64) any) []byte {
	j.mu.Lock()
	defer j.mu.Unlock()

	candSeq := j.lastSeq + 1
	ev := factory(candSeq)
	raw, err := json.Marshal(ev)
	if err != nil {
		logf("Не удалось сериализовать событие: %v", err)
		return nil
	}
	typ := eventTypeOf(ev, raw)
	droppable := isDroppableEventType(typ)
	minReclaim := j.minOverflowReclaimBytes()
	if j.size > j.maxBytes && j.ackedBytes+j.droppableBytes < minReclaim && droppable {
		// Журнал уже переполнен невытесняемыми неподтверждёнными событиями: отбрасываем LOG_BATCH/K6_STATUS в памяти без диска и компакции.
		j.droppedInMem++
		return nil
	}

	f, err := j.ensureOutLocked()
	if err != nil {
		logf("Не удалось записать событие в журнал: %v", err)
		return nil
	}
	prevSize := j.size
	line := make([]byte, len(raw)+1)
	copy(line, raw)
	line[len(raw)] = '\n'
	if _, werr := f.Write(line); werr != nil {
		logf("Ошибка записи события в журнал (возможно, переполнен диск): %v", werr)
		if terr := f.Truncate(prevSize); terr != nil {
			j.closeOutLocked()
			_ = os.Truncate(j.file, prevSize)
		}
		j.compactGen++
		j.closeOutLocked()
		return nil
	}
	j.lastSeq = candSeq
	sz := int64(len(line))
	j.size += sz
	var dropSz int64
	if droppable {
		dropSz = sz
		j.droppableBytes += sz
	}
	j.recordSpanLocked(j.lastSeq, sz, dropSz)
	if j.size > j.maxBytes && j.ackedBytes+j.droppableBytes >= minReclaim {
		j.compact()
	}
	return raw
}

// Unacked - неподтверждённые события по возрастанию seq (используется в тестах).
func (j *Journal) Unacked() [][]byte {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.acked >= j.lastSeq || j.size == 0 {
		return nil
	}
	var out [][]byte
	_ = streamJournalFile(j.file, func(raw []byte, h journalHeader) bool {
		if h.Seq > j.acked {
			cp := make([]byte, len(raw))
			copy(cp, raw)
			out = append(out, cp)
		}
		return true
	})
	return out
}

// ReadBatchAfter читает очередную порцию неподтверждённых событий с seq > afterSeq батчем без загрузки всего файла в память.
// Параметры offset и gen позволяют продолжать чтение с предыдущей файловой позиции за O(1), безопасно сбрасываясь при компакции/усечении.
func (j *Journal) ReadBatchAfter(afterSeq int64, offset int64, gen uint64, maxItems int, maxBytes int) (batch [][]byte, lastSeq int64, nextOffset int64, curGen uint64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.acked > afterSeq {
		afterSeq = j.acked
	}
	lastSeq = afterSeq
	curGen = j.compactGen
	if afterSeq >= j.lastSeq || j.size == 0 {
		if j.size > 0 && gen == j.compactGen {
			return nil, lastSeq, j.size, curGen
		}
		return nil, lastSeq, 0, curGen
	}
	if gen != j.compactGen || offset < 0 || offset > j.size {
		offset = 0
	}
	f, err := os.Open(j.file)
	if err != nil {
		return nil, lastSeq, 0, curGen
	}
	defer f.Close()
	if offset > 0 {
		if _, serr := f.Seek(offset, io.SeekStart); serr != nil {
			offset = 0
			_, _ = f.Seek(0, io.SeekStart)
		}
	}
	rd := bufio.NewReaderSize(f, journalIOBufSize)
	pos := offset
	totalBytes := 0
	for {
		line, consumed, ok, rerr := readJournalLineSized(rd)
		pos += consumed
		if len(line) > 0 && ok {
			var h journalHeader
			if json.Unmarshal(line, &h) == nil && h.Seq > 0 {
				if h.Seq > lastSeq {
					cp := make([]byte, len(line))
					copy(cp, line)
					batch = append(batch, cp)
					lastSeq = h.Seq
					totalBytes += len(cp)
					if (maxItems > 0 && len(batch) >= maxItems) || (maxBytes > 0 && totalBytes >= maxBytes) {
						return batch, lastSeq, pos, curGen
					}
				}
			} else {
				logf("Пропущена повреждённая запись журнала")
			}
		}
		if rerr != nil {
			break
		}
	}
	return batch, lastSeq, pos, curGen
}

// HasUnackedForRun проверяет, остались ли в журнале неподтверждённые события для указанного runId.
func (j *Journal) HasUnackedForRun(runID string) bool {
	if runID == "" {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.acked >= j.lastSeq || j.size == 0 {
		return false
	}
	found := false
	_ = streamJournalFile(j.file, func(_ []byte, h journalHeader) bool {
		if h.Seq > j.acked && h.RunID == runID {
			found = true
			return false
		}
		return true
	})
	return found
}

func (j *Journal) Ack(upTo int64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if upTo <= j.acked {
		return
	}
	if upTo > j.lastSeq {
		upTo = j.lastSeq
	}
	j.acked = upTo
	if j.acked >= j.lastSeq {
		if j.size > 0 {
			// Сохраняем journal.meta с fsync ДО Truncate(0), чтобы при падении/OOM lastSeq никогда не откатился назад.
			if !j.saveMeta(true) {
				return
			}
			if j.out != nil {
				if err := j.out.Truncate(0); err != nil {
					j.closeOutLocked()
					_ = os.Truncate(j.file, 0)
				} else {
					_, _ = j.out.Seek(0, 0)
				}
			} else {
				_ = os.Truncate(j.file, 0)
			}
			j.size = 0
			j.compactGen++
		} else {
			j.saveMetaThrottledLocked()
		}
		j.ackedBytes = 0
		j.droppableBytes = 0
		j.spans = j.spans[:0]
		j.lastCompactAck = j.acked
		return
	}

	j.advanceSpansAckLocked(j.acked)
	minReclaim := j.size / 4
	if minReclaim < 1<<20 {
		minReclaim = 1 << 20
	}
	if j.size > 1<<20 && j.acked-j.lastCompactAck >= 256 && j.ackedBytes >= minReclaim {
		j.compact()
	} else {
		j.saveMetaThrottledLocked()
	}
}

func (j *Journal) LastSeq() int64  { j.mu.Lock(); defer j.mu.Unlock(); return j.lastSeq }
func (j *Journal) AckedSeq() int64 { j.mu.Lock(); defer j.mu.Unlock(); return j.acked }

// compact потоково переписывает journal.jsonl -> journal.jsonl.tmp без загрузки всего файла в память.
// При превышении maxBytes вытесняет старейшие LOG_BATCH, затем старейшие K6_STATUS с гистерезисом до 0.75*maxBytes за один проход.
func (j *Journal) compact() {
	j.closeOutLocked()
	j.compactGen++
	j.compactions++

	targetBytes := (j.maxBytes * 3) / 4
	if targetBytes <= 0 {
		targetBytes = j.maxBytes
	}

	var dropLogTarget, dropStatusTarget int64
	if j.size > j.maxBytes {
		var unackedBytes, logBytes, statusBytes int64
		if err := streamJournalFile(j.file, func(raw []byte, h journalHeader) bool {
			if h.Seq > j.acked {
				sz := int64(len(raw)) + 1
				unackedBytes += sz
				switch h.Type {
				case "LOG_BATCH":
					logBytes += sz
				case "K6_STATUS":
					statusBytes += sz
				}
			}
			return true
		}); err != nil && !errors.Is(err, os.ErrNotExist) {
			logf("Не удалось прочитать журнал для оценки сжатия: %v", err)
			return
		}
		if unackedBytes > targetBytes {
			excess := unackedBytes - targetBytes
			if excess <= logBytes {
				dropLogTarget = excess
			} else {
				dropLogTarget = logBytes
				rem := excess - logBytes
				if rem <= statusBytes {
					dropStatusTarget = rem
				} else {
					dropStatusTarget = statusBytes
				}
			}
		}
	}

	inFile, err := os.Open(j.file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			j.size = 0
			j.ackedBytes = 0
			j.droppableBytes = 0
			j.spans = j.spans[:0]
			j.lastCompactAck = j.acked
			j.saveMeta(true)
			return
		}
		logf("Не удалось открыть журнал для сжатия: %v", err)
		return
	}

	tmp := j.file + ".tmp"
	outFile, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		_ = inFile.Close()
		logf("Не удалось создать временный файл журнала: %v", err)
		return
	}

	rd := bufio.NewReaderSize(inFile, journalIOBufSize)
	bw := bufio.NewWriterSize(outFile, journalIOBufSize)
	var written, droppedLogs, droppedStatus, newDroppableBytes int64
	var newSpans []seqSpan
	var writeErr error

	addNewSpan := func(seq, sz, dropSz int64) {
		if n := len(newSpans); n > 0 && newSpans[n-1].bytes < spanBucketBytes {
			newSpans[n-1].maxSeq = seq
			newSpans[n-1].bytes += sz
			newSpans[n-1].droppableBytes += dropSz
			return
		}
		newSpans = append(newSpans, seqSpan{maxSeq: seq, bytes: sz, droppableBytes: dropSz})
	}

	for {
		line, _, ok, rerr := readJournalLineSized(rd)
		if len(line) > 0 && ok {
			var h journalHeader
			if json.Unmarshal(line, &h) == nil && h.Seq > 0 {
				sz := int64(len(line)) + 1
				keep := h.Seq > j.acked
				if keep && h.Type == "LOG_BATCH" && droppedLogs < dropLogTarget {
					droppedLogs += sz
					keep = false
				}
				if keep && h.Type == "K6_STATUS" && droppedStatus < dropStatusTarget {
					droppedStatus += sz
					keep = false
				}
				if keep {
					if _, werr := bw.Write(line); werr != nil {
						writeErr = werr
						break
					}
					if werr := bw.WriteByte('\n'); werr != nil {
						writeErr = werr
						break
					}
					written += sz
					var dropSz int64
					if isDroppableEventType(h.Type) {
						dropSz = sz
						newDroppableBytes += sz
					}
					addNewSpan(h.Seq, sz, dropSz)
				}
			} else {
				logf("Пропущена повреждённая запись журнала")
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				writeErr = rerr
			}
			break
		}
	}

	_ = inFile.Close()
	if writeErr == nil {
		writeErr = bw.Flush()
	}
	if writeErr == nil {
		writeErr = outFile.Sync()
	}
	if cerr := outFile.Close(); writeErr == nil {
		writeErr = cerr
	}
	if writeErr != nil {
		_ = os.Remove(tmp)
		logf("Не удалось сжать журнал: %v", writeErr)
		return
	}

	if written == 0 {
		_ = os.Remove(tmp)
		if !j.saveMeta(true) {
			return
		}
		if err := os.Truncate(j.file, 0); err != nil {
			logf("Не удалось усечь пустой журнал после сжатия: %v", err)
			return
		}
		j.size = 0
		j.droppableBytes = 0
		j.spans = j.spans[:0]
		j.ackedBytes = 0
		j.lastCompactAck = j.acked
		return
	}
	if err := os.Rename(tmp, j.file); err != nil {
		_ = os.Remove(tmp)
		logf("Не удалось переименовать сжатый журнал: %v", err)
		return
	}
	j.size = written
	j.droppableBytes = newDroppableBytes
	j.spans = newSpans
	j.ackedBytes = 0
	j.lastCompactAck = j.acked
	j.saveMeta(true)
}

func streamJournalFile(path string, fn func(raw []byte, h journalHeader) bool) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	rd := bufio.NewReaderSize(f, journalIOBufSize)
	for {
		line, _, ok, rerr := readJournalLineSized(rd)
		if len(line) > 0 && ok {
			var h journalHeader
			if json.Unmarshal(line, &h) == nil && h.Seq > 0 {
				if !fn(line, h) {
					return nil
				}
			} else {
				logf("Пропущена повреждённая запись журнала")
			}
		}
		if rerr != nil {
			if rerr == io.EOF {
				return nil
			}
			return rerr
		}
	}
}

func readJournalLine(rd *bufio.Reader) (line []byte, ok bool, err error) {
	line, _, ok, err = readJournalLineSized(rd)
	return line, ok, err
}

// readJournalLineSized читает одну строку из rd без лишних аллокаций при длине <= 64 КБ и с защитой от переполнения памяти,
// возвращая также точное число прочитанных сырых байт consumed для позиционирования файла при потоковом реплее.
func readJournalLineSized(rd *bufio.Reader) (line []byte, consumed int64, ok bool, err error) {
	frag, err := rd.ReadSlice('\n')
	consumed = int64(len(frag))
	if err != bufio.ErrBufferFull {
		return bytes.TrimSpace(frag), consumed, true, err
	}
	var buf []byte
	overflow := false
	buf = append(buf, frag...)
	for err == bufio.ErrBufferFull {
		frag, err = rd.ReadSlice('\n')
		consumed += int64(len(frag))
		if !overflow {
			if len(buf)+len(frag) <= maxJournalLineSize {
				buf = append(buf, frag...)
			} else {
				overflow = true
				buf = nil
			}
		}
	}
	if overflow {
		logf("Пропущена чрезмерно длинная запись журнала (> %d байт)", maxJournalLineSize)
		return nil, consumed, false, err
	}
	return bytes.TrimSpace(buf), consumed, true, err
}
