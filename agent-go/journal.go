package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

const (
	journalIOBufSize   = 64 * 1024
	maxJournalLineSize = 32 << 20 // защита от повреждения файла: строка > 32 МБ дренируется без OOM
)

// Journal - дисковый журнал событий (JSON на строку): события удаляются после ACK сервера. seq монотонный и переживает
// рестарт. При переполнении сначала вытесняются LOG_BATCH, затем K6_STATUS; остальные события не вытесняются никогда.
type Journal struct {
	mu             sync.Mutex
	file           string
	meta           string
	maxBytes       int64
	lastSeq        int64
	acked          int64
	lastCompactAck int64
	out            *os.File
	size           int64
}

type journalHeader struct {
	Seq   int64  `json:"seq"`
	Type  string `json:"type"`
	RunID string `json:"runId"`
}

func OpenJournal(dir string, maxBytes int64) (*Journal, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	j := &Journal{
		file:     filepath.Join(dir, "journal.jsonl"),
		meta:     filepath.Join(dir, "journal.meta"),
		maxBytes: maxBytes,
	}
	j.loadMeta()
	return j, nil
}

func NewJournal(dir string, maxBytes int64) (*Journal, error) {
	return OpenJournal(dir, maxBytes)
}

func (j *Journal) loadMeta() {
	if b, err := os.ReadFile(j.meta); err == nil {
		parts := strings.Split(strings.TrimSpace(string(b)), ",")
		if len(parts) > 0 {
			j.lastSeq, _ = strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
		}
		if len(parts) > 1 {
			j.acked, _ = strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		}
	}
	if st, err := os.Stat(j.file); err == nil {
		j.size = st.Size()
	}
	// Восстанавливаем lastSeq из максимального seq в journal.jsonl (так как Append не делает fsync на journal.meta);
	// если journal.jsonl пуст после компакции, используется значение из journal.meta.
	_ = streamJournalFile(j.file, func(_ []byte, h journalHeader) bool {
		if h.Seq > j.lastSeq {
			j.lastSeq = h.Seq
		}
		return true
	})
	if j.acked > j.lastSeq {
		j.acked = j.lastSeq
	}
	j.lastCompactAck = j.acked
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

func (j *Journal) saveMeta(syncDisk bool) {
	if err := writeFileOpts(j.meta, []byte(fmt.Sprintf("%d,%d", j.lastSeq, j.acked)), 0o644, syncDisk); err != nil {
		logf("Не удалось записать meta журнала: %v", err)
	}
}

func (j *Journal) ensureOutLocked() (*os.File, error) {
	if j.out != nil {
		return j.out, nil
	}
	f, err := os.OpenFile(j.file, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	if st, serr := f.Stat(); serr == nil {
		j.size = st.Size()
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

// Close закрывает дескриптор journal.jsonl и сохраняет journal.meta на диск.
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
	j.lastSeq++
	raw, err := json.Marshal(factory(j.lastSeq))
	if err != nil {
		j.lastSeq--
		logf("Не удалось сериализовать событие: %v", err)
		return nil
	}
	f, err := j.ensureOutLocked()
	if err != nil {
		logf("Не удалось записать событие в журнал: %v", err)
		return raw
	}
	line := make([]byte, len(raw)+1)
	copy(line, raw)
	line[len(raw)] = '\n'
	if _, werr := f.Write(line); werr != nil {
		logf("Ошибка записи события в журнал (возможно, переполнен диск): %v", werr)
		j.closeOutLocked()
		return raw
	}
	j.size += int64(len(line))
	if j.size > j.maxBytes {
		j.compact()
	}
	return raw
}

// Unacked - неподтверждённые события по возрастанию seq.
func (j *Journal) Unacked() [][]byte {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.acked >= j.lastSeq {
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

// HasUnackedForRun проверяет, остались ли в журнале неподтверждённые события для указанного runId.
func (j *Journal) HasUnackedForRun(runID string) bool {
	if runID == "" {
		return false
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.acked >= j.lastSeq {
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
		j.closeOutLocked()
		_ = os.Remove(j.file)
		j.size = 0
		j.lastCompactAck = j.acked
		j.saveMeta(true)
	} else if j.size > 1<<20 && (j.acked-j.lastCompactAck >= 256 || j.size > j.maxBytes/2) {
		j.compact()
	} else {
		j.saveMeta(false)
	}
}

func (j *Journal) LastSeq() int64  { j.mu.Lock(); defer j.mu.Unlock(); return j.lastSeq }
func (j *Journal) AckedSeq() int64 { j.mu.Lock(); defer j.mu.Unlock(); return j.acked }

// compact потоково переписывает journal.jsonl -> journal.jsonl.tmp без загрузки всего файла в память.
func (j *Journal) compact() {
	j.closeOutLocked()

	dropLogs := false
	dropStatus := false
	if j.size > j.maxBytes {
		var unackedBytes, logBytes int64
		if err := streamJournalFile(j.file, func(raw []byte, h journalHeader) bool {
			if h.Seq > j.acked {
				sz := int64(len(raw)) + 1
				unackedBytes += sz
				if h.Type == "LOG_BATCH" {
					logBytes += sz
				}
			}
			return true
		}); err != nil && !errors.Is(err, os.ErrNotExist) {
			logf("Не удалось прочитать журнал для оценки сжатия: %v", err)
			return
		}
		if unackedBytes > j.maxBytes {
			dropLogs = true
		}
		if unackedBytes-logBytes > j.maxBytes {
			dropStatus = true
		}
	}

	inFile, err := os.Open(j.file)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			j.size = 0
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
	var written int64
	var writeErr error

	for {
		line, ok, rerr := readJournalLine(rd)
		if len(line) > 0 && ok {
			var h journalHeader
			if json.Unmarshal(line, &h) == nil && h.Seq > 0 {
				keep := h.Seq > j.acked &&
					!(dropLogs && h.Type == "LOG_BATCH") &&
					!(dropStatus && h.Type == "K6_STATUS")
				if keep {
					if _, werr := bw.Write(line); werr != nil {
						writeErr = werr
						break
					}
					if werr := bw.WriteByte('\n'); werr != nil {
						writeErr = werr
						break
					}
					written += int64(len(line)) + 1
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
		_ = os.Remove(j.file)
		j.size = 0
	} else {
		if err := os.Rename(tmp, j.file); err != nil {
			_ = os.Remove(tmp)
			logf("Не удалось переименовать сжатый журнал: %v", err)
			return
		}
		j.size = written
	}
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
		line, ok, rerr := readJournalLine(rd)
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

// readJournalLine читает одну строку из rd без лишних аллокаций при длине <= 64 КБ и с защитой от переполнения памяти.
// ok == false означает, что строка превысила maxJournalLineSize и была дренирована как повреждённая.
func readJournalLine(rd *bufio.Reader) (line []byte, ok bool, err error) {
	frag, err := rd.ReadSlice('\n')
	if err != bufio.ErrBufferFull {
		return bytes.TrimSpace(frag), true, err
	}
	var buf []byte
	overflow := false
	buf = append(buf, frag...)
	for err == bufio.ErrBufferFull {
		frag, err = rd.ReadSlice('\n')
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
		return nil, false, err
	}
	return bytes.TrimSpace(buf), true, err
}
