package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
)

const defaultMaxLogBytes = 10 << 20

var (
	logger  = log.New(os.Stderr, "", log.LstdFlags|log.Lmicroseconds)
	verbose = false
)

func logf(format string, a ...any) { logger.Printf("INFO  "+format, a...) }
func debugf(format string, a ...any) {
	if verbose {
		logger.Printf("DEBUG "+format, a...)
	}
}

func bigInt(n int64) *big.Int { return big.NewInt(n) }

// rotatingWriter потокобезопасно пишет лог агента и ротирует его в <path>.1 при превышении maxBytes в рантайме.
type rotatingWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
}

func newRotatingWriter(path string, maxBytes int64) (*rotatingWriter, error) {
	if maxBytes <= 0 {
		maxBytes = defaultMaxLogBytes
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	w := &rotatingWriter{path: path, maxBytes: maxBytes}
	if st, err := os.Stat(path); err == nil && st.Size() > maxBytes {
		_ = os.Remove(path + ".1")
		_ = os.Rename(path, path+".1")
	}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *rotatingWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	w.size = 0
	if st, serr := f.Stat(); serr == nil {
		w.size = st.Size()
	}
	w.file = f
	return nil
}

func (w *rotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	backup := w.path + ".1"
	_ = os.Remove(backup)
	if err := os.Rename(w.path, backup); err != nil && !errors.Is(err, os.ErrNotExist) {
		f, oerr := os.OpenFile(w.path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
		if oerr != nil {
			return oerr
		}
		_ = f.Close()
	}
	return w.openLocked()
}

func (w *rotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	if w.size > 0 && w.size+int64(len(p)) > w.maxBytes {
		if err := w.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *rotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file != nil {
		err := w.file.Close()
		w.file = nil
		return err
	}
	return nil
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "version") {
		fmt.Println("k6-lab-agent", version)
		return
	}
	cfg, err := loadConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, "Ошибка конфигурации:", err)
		os.Exit(2)
	}
	logCloser := setupLogging(cfg)
	if logCloser != nil {
		defer logCloser.Close()
	}
	journal, err := NewJournal(filepath.Join(cfg.Home, "data"), cfg.JournalMaxBytes)
	if err != nil {
		logf("Не удалось открыть журнал событий: %v", err)
		os.Exit(1)
	}
	defer journal.Close()
	var conn *Conn
	runs := NewRunManager(cfg, func(factory func(seq int64) any) {
		if conn != nil {
			conn.Emit(factory)
		} else {
			journal.Append(factory)
		}
	})
	runs.SetJournal(journal)
	conn = NewConn(cfg, journal, runs, NewSystemMetrics(cfg.Home))

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	conn.Run(ctx)
	runs.Shutdown()
}

// dualLogWriter пишет в оба назначения независимо: ошибка записи в stderr (EPIPE/EBADF при закрытом терминале)
// не прерывает запись в ротируемый лог-файл агента.
type dualLogWriter struct {
	stderr io.Writer
	file   io.Writer
}

func (d *dualLogWriter) Write(p []byte) (int, error) {
	if d.stderr != nil {
		_, _ = d.stderr.Write(p)
	}
	if d.file != nil {
		return d.file.Write(p)
	}
	return len(p), nil
}

// setupLogging: в stderr (journald под systemd) и, если задан logging.file.name, в файл с runtime-ротацией при > 10 МБ.
func setupLogging(cfg *Config) io.Closer {
	verbose = os.Getenv("AGENT_DEBUG") != ""
	if cfg.LogFile == "" {
		return nil
	}
	rw, err := newRotatingWriter(cfg.LogFile, defaultMaxLogBytes)
	if err != nil {
		logger.SetOutput(os.Stderr)
		logf("Не удалось открыть лог-файл %s: %v", cfg.LogFile, err)
		return nil
	}
	logger.SetOutput(&dualLogWriter{stderr: os.Stderr, file: rw})
	return rw
}
