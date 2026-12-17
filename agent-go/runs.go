package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const maxSummaryBytes = 3 << 20

// RunManager - жизненный цикл run на агенте: PREPARE (скачать и проверить архив, нарезать данные, собрать окружение),
// START в заданное время, логи, статус k6, STOP (SIGINT с эскалацией в SIGKILL через 60 с), ABORT (SIGKILL),
// PAUSE/RESUME/SCALE_VUS через REST API k6. Потеря связи с сервером тест не прерывает: события копятся в дисковом журнале.
type RunManager struct {
	cfg               *Config
	journal           *Journal
	emit              func(factory func(seq int64) any)
	mu                sync.Mutex
	runs              map[string]*Run
	usedPorts         map[int]bool
	portLocks         map[int]net.Listener
	cleanupTimers     map[*Run]*time.Timer
	cleanupDelay      time.Duration
	cleanupRetryDelay time.Duration
	preparedTTL       time.Duration
	stopKillTimeout   time.Duration
	shuttingDown      bool
	wg                sync.WaitGroup
	httpc             *http.Client
}

type Run struct {
	id     string
	prep   Prepare
	dir    string
	ctx    context.Context
	cancel context.CancelFunc

	eventMu       sync.Mutex // сериализует переходы состояния run и запись lifecycle-событий в журнал (порядок локов: eventMu -> mu)
	mu            sync.Mutex
	work          string
	state         string
	cmd           *exec.Cmd
	env           map[string]string
	masker        *Masker
	notes         []string
	logs          *LogBatcher
	prepTimer     *time.Timer
	startTimer    *time.Timer
	stopTimer     *time.Timer
	pollStop      chan struct{}
	pollDone      chan struct{}
	prepActive    bool
	cancelled     bool
	stopRequested bool
	aborted       bool
	exitCode      *int
	finalSeq      int64
	apiPort       int
	api           *K6Api
	proxy         *RWProxy
	liveSrv       *LivePlanServer
	segmented     bool
	lastScaleVus  int
	pausedVus     int
	hasPausedVus  bool
	softPaused    bool
}

func (r *Run) runCtx() context.Context {
	if r.ctx != nil {
		return r.ctx
	}
	return context.Background()
}

func (r *Run) scrubSecretsAndCmdLocked() {
	r.prep = Prepare{}
	r.env = nil
	r.masker = nil
	r.notes = nil
	r.work = ""
	r.cmd = nil
}

func matchesOrphanK6Cmdline(cmdline []byte, runDir string) bool {
	if len(cmdline) == 0 || runDir == "" {
		return false
	}
	args := strings.Split(string(cmdline), "\x00")
	if len(args) == 0 || strings.TrimSpace(args[0]) == "" {
		return false
	}
	exeBase := strings.ToLower(filepath.Base(strings.ReplaceAll(args[0], "\\", "/")))
	if !strings.Contains(exeBase, "k6") {
		return false
	}
	normDir := strings.TrimRight(filepath.ToSlash(runDir), "/")
	if normDir == "" {
		return false
	}
	prefix := normDir + "/"
	for _, arg := range args[1:] {
		normArg := filepath.ToSlash(arg)
		if normArg == normDir || strings.HasPrefix(normArg, prefix) {
			return true
		}
	}
	return false
}

func NewRunManager(cfg *Config, emit func(factory func(seq int64) any)) *RunManager {
	// При старте завершаем оставшиеся осиротевшие процессы k6 и чистим временные каталоги run от прежнего процесса агента
	runsRoot := filepath.Join(cfg.Home, "runs")
	if entries, err := os.ReadDir(runsRoot); err == nil {
		for _, e := range entries {
			runDir := filepath.Join(runsRoot, e.Name())
			cleanupOrphanRunProcess(runDir)
			_ = os.RemoveAll(runDir)
		}
	}
	return &RunManager{
		cfg:               cfg,
		emit:              emit,
		runs:              map[string]*Run{},
		usedPorts:         map[int]bool{},
		portLocks:         map[int]net.Listener{},
		cleanupTimers:     map[*Run]*time.Timer{},
		cleanupDelay:      10 * time.Minute,
		cleanupRetryDelay: 30 * time.Second,
		preparedTTL:       60 * time.Minute,
		stopKillTimeout:   60 * time.Second,
		httpc:             &http.Client{Timeout: 10 * time.Minute},
	}
}

func (m *RunManager) SetJournal(j *Journal) {
	m.mu.Lock()
	m.journal = j
	m.mu.Unlock()
}

func (m *RunManager) get(id string) *Run {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.runs[id]
}

func (r *Run) stopTimersLocked() {
	if r.prepTimer != nil {
		r.prepTimer.Stop()
		r.prepTimer = nil
	}
	if r.startTimer != nil {
		r.startTimer.Stop()
		r.startTimer = nil
	}
	if r.stopTimer != nil {
		r.stopTimer.Stop()
		r.stopTimer = nil
	}
}

func (m *RunManager) releasePort(r *Run) {
	r.mu.Lock()
	port := r.apiPort
	r.apiPort = 0
	r.mu.Unlock()
	if port > 0 {
		m.mu.Lock()
		delete(m.usedPorts, port)
		ln := m.portLocks[port]
		delete(m.portLocks, port)
		m.mu.Unlock()
		if ln != nil {
			_ = ln.Close()
		}
	}
}

func (m *RunManager) remove(r *Run) {
	r.mu.Lock()
	r.stopTimersLocked()
	r.mu.Unlock()
	m.releasePort(r)
	m.mu.Lock()
	if t, ok := m.cleanupTimers[r]; ok {
		t.Stop()
		delete(m.cleanupTimers, r)
	}
	if m.runs[r.id] == r {
		delete(m.runs, r.id)
	}
	m.mu.Unlock()
}

func (r *Run) getState() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state
}

func (r *Run) isPrepActive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.prepActive
}

func (r *Run) setState(s string) {
	r.mu.Lock()
	r.state = s
	r.mu.Unlock()
}

func (r *Run) pid() *int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cmd == nil || r.cmd.Process == nil {
		return nil
	}
	p := int64(r.cmd.Process.Pid)
	return &p
}

// emitFinal записывает финальное событие завершившегося run (EXIT / PREPARE_FAILED) и запоминает его seq для O(1) проверки ACK.
func (m *RunManager) emitFinal(r *Run, factory func(seq int64) any) {
	var assigned int64
	m.emit(func(seq int64) any {
		assigned = seq
		return factory(seq)
	})
	if assigned > 0 {
		m.mu.Lock()
		j := m.journal
		m.mu.Unlock()
		if j == nil || j.LastSeq() >= assigned {
			r.mu.Lock()
			if assigned > r.finalSeq {
				r.finalSeq = assigned
			}
			r.mu.Unlock()
		}
	}
}

func (m *RunManager) hasUnackedEvents(r *Run, j *Journal) bool {
	if j == nil {
		return false
	}
	r.mu.Lock()
	fseq := r.finalSeq
	r.mu.Unlock()
	if fseq > 0 {
		return j.AckedSeq() < fseq
	}
	return j.HasUnackedForRun(r.id)
}

// AgentRuns / ActiveRunIDs - состояние для HELLO и heartbeat.
func (m *RunManager) AgentRuns() []AgentRun {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []AgentRun{}
	for _, r := range m.runs {
		r.mu.Lock()
		state := r.state
		if state == stStarting {
			state = stPrepared // в Java-протоколе AgentRunState нет промежуточного STARTING
		}
		ar := AgentRun{RunID: r.id, State: state, ExitCode: r.exitCode}
		if r.state != stExited && r.cmd != nil && r.cmd.Process != nil {
			p := int64(r.cmd.Process.Pid)
			ar.Pid = &p
		}
		r.mu.Unlock()
		out = append(out, ar)
	}
	return out
}

func (m *RunManager) ActiveRunIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []string{}
	for _, r := range m.runs {
		r.mu.Lock()
		st := r.state
		r.mu.Unlock()
		if st == stStarting || st == stRunning || st == stStopping {
			out = append(out, r.id)
		}
	}
	return out
}

func (m *RunManager) Shutdown() {
	m.mu.Lock()
	m.shuttingDown = true
	for r, t := range m.cleanupTimers {
		t.Stop()
		delete(m.cleanupTimers, r)
	}
	list := make([]*Run, 0, len(m.runs))
	for _, r := range m.runs {
		list = append(list, r)
	}
	m.mu.Unlock()
	for _, r := range list {
		r.mu.Lock()
		r.cancelled = true
		r.stopTimersLocked()
		if r.cancel != nil {
			r.cancel()
		}
		if r.pollStop != nil {
			close(r.pollStop)
			r.pollStop = nil
		}
		liveSrv := r.liveSrv
		r.liveSrv = nil
		proxy := r.proxy
		r.proxy = nil
		r.mu.Unlock()
		r.killQuietly()
		if liveSrv != nil {
			liveSrv.Close()
		}
		if proxy != nil {
			proxy.Close()
		}
	}
	m.wg.Wait()
	for _, r := range list {
		r.mu.Lock()
		logs := r.logs
		r.logs = nil
		r.mu.Unlock()
		if logs != nil {
			logs.Close()
		}
	}
	m.mu.Lock()
	locks := make([]net.Listener, 0, len(m.portLocks))
	for p, ln := range m.portLocks {
		if ln != nil {
			locks = append(locks, ln)
		}
		delete(m.portLocks, p)
	}
	m.usedPorts = map[int]bool{}
	m.mu.Unlock()
	for _, ln := range locks {
		_ = ln.Close()
	}
}

// ------------------------------------------------------------------ команды

func (m *RunManager) HandleCommand(typ string, raw []byte) CmdAck {
	var base struct {
		CmdID string `json:"cmdId"`
	}
	_ = json.Unmarshal(raw, &base)
	switch typ {
	case "PREPARE":
		var p Prepare
		if err := json.Unmarshal(raw, &p); err != nil {
			return ackErr(base.CmdID, err.Error())
		}
		return m.prepare(p)
	case "START":
		var s Start
		if err := json.Unmarshal(raw, &s); err != nil {
			return ackErr(base.CmdID, err.Error())
		}
		return m.start(s)
	case "CANCEL_PREPARE":
		var c RunCmd
		_ = json.Unmarshal(raw, &c)
		return m.cancelPrepare(c)
	case "STOP_ALL":
		m.mu.Lock()
		list := make([]*Run, 0, len(m.runs))
		for _, r := range m.runs {
			list = append(list, r)
		}
		m.mu.Unlock()
		for _, r := range list {
			if r.getState() != stExited {
				_ = m.stop(r)
			}
		}
		return ackOK(base.CmdID)
	case "CLEANUP":
		var c RunCmd
		if err := json.Unmarshal(raw, &c); err != nil {
			return ackErr(base.CmdID, err.Error())
		}
		if r := m.get(c.RunID); r != nil && r.getState() == stExited {
			m.mu.Lock()
			j := m.journal
			retryDelay := m.cleanupRetryDelay
			m.mu.Unlock()
			if r.isPrepActive() {
				m.scheduleCleanupAfter(r, retryDelay, false)
			} else {
				if r.dir != "" {
					_ = os.RemoveAll(r.dir)
				}
				if !m.hasUnackedEvents(r, j) {
					m.remove(r)
				} else {
					m.scheduleCleanupAfter(r, retryDelay, false)
				}
			}
		}
		return ackOK(c.CmdID)
	case "STOP", "ABORT", "PAUSE", "RESUME", "SCALE_VUS":
		var c RunCmd
		if err := json.Unmarshal(raw, &c); err != nil {
			return ackErr(base.CmdID, err.Error())
		}
		r := m.get(c.RunID)
		if r == nil {
			return ackErr(c.CmdID, "run "+c.RunID+" не найден на агенте")
		}
		var err error
		switch typ {
		case "STOP":
			err = m.stop(r)
		case "ABORT":
			m.abort(r)
		case "PAUSE", "RESUME", "SCALE_VUS":
			var api *K6Api
			if api, err = r.apiClient(); err == nil {
				rctx := r.runCtx()
				switch typ {
				case "PAUSE":
					r.mu.Lock()
					seg := r.segmented
					alreadySoftPaused := r.softPaused
					pauseVus := r.lastScaleVus
					r.mu.Unlock()
					if seg {
						if !alreadySoftPaused {
							if st, serr := api.StatusContext(rctx); serr == nil {
								pauseVus = int(st.Vus)
							}
						}
						err = api.ScaleVusContext(rctx, 0)
						if err == nil {
							r.mu.Lock()
							if !r.softPaused {
								r.pausedVus = pauseVus
								r.hasPausedVus = true
								r.softPaused = true
							}
							r.mu.Unlock()
						}
					} else {
						err = api.PauseContext(rctx, true)
					}
				case "RESUME":
					r.mu.Lock()
					seg := r.segmented
					softPaused := r.softPaused
					restore := r.lastScaleVus
					if r.hasPausedVus {
						restore = r.pausedVus
					}
					r.mu.Unlock()
					if seg {
						if !softPaused {
							return ackOK(c.CmdID)
						}
						err = api.ScaleVusContext(rctx, restore)
						if err == nil {
							r.mu.Lock()
							r.softPaused = false
							r.pausedVus = 0
							r.hasPausedVus = false
							r.lastScaleVus = restore
							r.mu.Unlock()
						}
					} else {
						err = api.PauseContext(rctx, false)
						if err == nil {
							r.mu.Lock()
							r.softPaused = false
							r.pausedVus = 0
							r.hasPausedVus = false
							r.mu.Unlock()
						}
					}
				default:
					r.mu.Lock()
					if r.softPaused {
						r.pausedVus = c.Vus
						r.hasPausedVus = true
						r.lastScaleVus = c.Vus
						r.mu.Unlock()
						break
					}
					r.mu.Unlock()
					err = api.ScaleVusContext(rctx, c.Vus)
					if err == nil {
						r.mu.Lock()
						if r.softPaused {
							r.pausedVus = c.Vus
							r.hasPausedVus = true
						}
						r.lastScaleVus = c.Vus
						r.mu.Unlock()
					}
				}
			}
		}
		if err != nil {
			return ackErr(c.CmdID, err.Error())
		}
		return ackOK(c.CmdID)
	case "LIVE_PLAN":
		var c LivePlanCmd
		if err := json.Unmarshal(raw, &c); err != nil {
			return ackErr(base.CmdID, err.Error())
		}
		r := m.get(c.RunID)
		if r == nil {
			return ackErr(c.CmdID, "run "+c.RunID+" не найден на агенте")
		}
		r.mu.Lock()
		liveSrv := r.liveSrv
		r.mu.Unlock()
		if liveSrv == nil {
			return ackErr(c.CmdID, "run "+c.RunID+" запущен без живого управления операциями")
		}
		plan := strings.TrimSpace(c.PlanJSON)
		if plan == "" || !json.Valid([]byte(plan)) {
			return ackErr(c.CmdID, "некорректный JSON плана операций")
		}
		api, err := r.apiClient()
		if err != nil {
			return ackErr(c.CmdID, err.Error())
		}
		if c.Vus != nil {
			r.mu.Lock()
			isSoftPaused := r.softPaused
			if isSoftPaused {
				r.pausedVus = *c.Vus
				r.hasPausedVus = true
				r.lastScaleVus = *c.Vus
			}
			r.mu.Unlock()
			if !isSoftPaused {
				if err := api.ScaleVusContext(r.runCtx(), *c.Vus); err != nil {
					return ackErr(c.CmdID, err.Error())
				}
				r.mu.Lock()
				if r.softPaused {
					r.pausedVus = *c.Vus
					r.hasPausedVus = true
				}
				r.lastScaleVus = *c.Vus
				r.mu.Unlock()
			}
		}
		if err := liveSrv.Update(plan); err != nil {
			return ackErr(c.CmdID, err.Error())
		}
		return ackOK(c.CmdID)
	}
	return ackErr(base.CmdID, "Неизвестная команда "+typ)
}

func (r *Run) apiClient() (*K6Api, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.state != stRunning && r.state != stStopping {
		return nil, fmt.Errorf("k6 не запущен (состояние %s)", r.state)
	}
	if r.api == nil {
		r.api = NewK6Api(r.apiPort)
	}
	return r.api, nil
}

func validRunID(id string) bool {
	if id == "" || strings.Contains(id, "..") || strings.ContainsAny(id, `/\`) {
		return false
	}
	return filepath.Base(id) == id
}

func (m *RunManager) prepare(p Prepare) CmdAck {
	if !validRunID(p.RunID) {
		return ackErr(p.CmdID, "недопустимый runId: "+p.RunID)
	}
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return ackErr(p.CmdID, "агент завершает работу")
	}
	if _, ok := m.runs[p.RunID]; ok {
		m.mu.Unlock()
		return ackOK(p.CmdID) // повторная доставка PREPARE: не готовим заново
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &Run{id: p.RunID, prep: p, dir: filepath.Join(m.cfg.Home, "runs", p.RunID),
		ctx: ctx, cancel: cancel, state: stPreparing, prepActive: true,
		env: map[string]string{}, masker: NewMasker(nil)}
	m.runs[p.RunID] = r
	m.wg.Add(1)
	m.mu.Unlock()
	go m.doPrepare(r)
	return ackOK(p.CmdID)
}

func (m *RunManager) expirePrepared(r *Run) {
	r.eventMu.Lock()
	r.mu.Lock()
	if r.state != stPrepared || r.startTimer != nil || r.cancelled {
		r.mu.Unlock()
		r.eventMu.Unlock()
		return
	}
	r.cancelled = true
	r.prepTimer = nil
	if r.cancel != nil {
		r.cancel()
	}
	r.state = stExited
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()
	r.eventMu.Unlock()
	logf("run %s: превышен TTL ожидания START в состоянии PREPARED (%v), очистка временных файлов", r.id, m.preparedTTL)
	m.remove(r)
	_ = os.RemoveAll(r.dir)
}

func (m *RunManager) start(s Start) CmdAck {
	r := m.get(s.RunID)
	if r == nil {
		return ackErr(s.CmdID, "run "+s.RunID+" не подготовлен")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	switch r.state {
	case stRunning, stStarting:
		return ackOK(s.CmdID)
	case stPrepared:
	default:
		return ackErr(s.CmdID, "run в состоянии "+r.state+", START возможен только после PREPARED")
	}
	delay := s.StartAt - time.Now().UnixMilli()
	if delay < -2000 {
		return ackErr(s.CmdID, fmt.Sprintf("Время старта уже прошло на %d мс", -delay))
	}
	if delay < 0 {
		delay = 0
	}
	if r.prepTimer != nil {
		r.prepTimer.Stop()
		r.prepTimer = nil
	}
	if r.startTimer != nil {
		r.startTimer.Stop()
	}
	r.startTimer = time.AfterFunc(time.Duration(delay)*time.Millisecond, func() { m.launch(r) })
	return ackOK(s.CmdID)
}

func (m *RunManager) cancelPrepare(c RunCmd) CmdAck {
	r := m.get(c.RunID)
	if r == nil {
		return ackOK(c.CmdID)
	}
	r.eventMu.Lock()
	r.mu.Lock()
	st := r.state
	if st == stRunning || st == stStopping {
		// отмена пришла, когда k6 уже стартовал: сервер этот run больше не ведёт
		r.cancelled = true
		r.aborted = true
		r.stopTimersLocked()
		r.mu.Unlock()
		r.eventMu.Unlock()
		r.killQuietly()
		return ackOK(c.CmdID)
	}
	if st == stStarting {
		// k6 ещё не запустился: ставим только cancelled (без aborted), чтобы finishCancelledBeforeStart не слал ложный EXIT(SIGKILL)
		r.cancelled = true
		r.stopTimersLocked()
		r.mu.Unlock()
		r.eventMu.Unlock()
		return ackOK(c.CmdID)
	}
	r.cancelled = true
	r.stopTimersLocked()
	if r.cancel != nil {
		r.cancel()
	}
	if st == stPreparing {
		// doPrepare сам удалит r и r.dir после выхода из prepareSteps — избегаем гонки RemoveAll с записью файлов
		r.mu.Unlock()
		r.eventMu.Unlock()
		return ackOK(c.CmdID)
	}
	r.state = stExited
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()
	r.eventMu.Unlock()
	m.remove(r)
	_ = os.RemoveAll(r.dir)
	return ackOK(c.CmdID)
}

// ------------------------------------------------------------------ PREPARE

func (m *RunManager) doPrepare(r *Run) {
	defer m.wg.Done()
	defer func() {
		r.mu.Lock()
		r.prepActive = false
		r.mu.Unlock()
	}()
	r.mu.Lock()
	p := r.prep
	r.mu.Unlock()

	err := m.prepareSteps(r, p)
	if err == nil {
		m.mu.Lock()
		ttl := m.preparedTTL
		shuttingDown := m.shuttingDown
		m.mu.Unlock()

		r.eventMu.Lock()
		r.mu.Lock()
		if r.cancelled || shuttingDown || r.state != stPreparing {
			alreadyExited := r.state == stExited || r.stopRequested || r.aborted
			r.state = stExited
			r.stopTimersLocked()
			r.scrubSecretsAndCmdLocked()
			r.mu.Unlock()
			r.eventMu.Unlock()
			_ = os.RemoveAll(r.dir)
			if !alreadyExited {
				m.remove(r)
			}
			return
		}
		r.state = stPrepared
		if ttl > 0 {
			r.prepTimer = time.AfterFunc(ttl, func() { m.expirePrepared(r) })
		}
		r.mu.Unlock()
		m.emit(func(seq int64) any { return Prepared{Type: "PREPARED", Seq: seq, Ts: nowMs(), RunID: r.id} })
		r.eventMu.Unlock()
		logf("run %s подготовлен", r.id)
		return
	}
	logf("PREPARE run %s не удался: %v", r.id, err)
	_ = os.RemoveAll(r.dir)
	r.eventMu.Lock()
	r.mu.Lock()
	cancelled := r.cancelled
	alreadyExited := r.state == stExited || r.stopRequested || r.aborted
	r.state = stExited
	r.stopTimersLocked()
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()
	if !cancelled && !alreadyExited {
		reason := err.Error()
		m.emitFinal(r, func(seq int64) any {
			return PrepareFailed{Type: "PREPARE_FAILED", Seq: seq, Ts: nowMs(), RunID: r.id, Reason: reason}
		})
		r.eventMu.Unlock()
		m.scheduleCleanup(r)
	} else {
		r.eventMu.Unlock()
		if !alreadyExited {
			m.remove(r)
		}
	}
}

func (m *RunManager) prepareSteps(r *Run, p Prepare) error {
	if err := os.MkdirAll(r.dir, 0o755); err != nil {
		return err
	}
	archive := filepath.Join(r.dir, "script.zip")
	sum, err := m.download(r.ctx, p.ArtifactURL, archive)
	if err != nil {
		return err
	}
	if p.ArtifactSha256 != "" && !strings.EqualFold(p.ArtifactSha256, sum) {
		return fmt.Errorf("sha256 архива не совпадает (получен %s, ожидался %s)", sum, p.ArtifactSha256)
	}
	work := filepath.Join(r.dir, "work")
	if err := extractZip(r.ctx, archive, work); err != nil {
		return err
	}
	_ = os.Remove(archive)
	entryPath := filepath.Join(work, filepath.FromSlash(p.Entrypoint))
	if rel, e := filepath.Rel(work, entryPath); e != nil || strings.HasPrefix(rel, "..") {
		return fmt.Errorf("Entrypoint %s выходит за пределы архива", p.Entrypoint)
	}
	if st, err := os.Stat(entryPath); err != nil || st.IsDir() {
		return fmt.Errorf("Entrypoint %s не найден в архиве", p.Entrypoint)
	}
	r.mu.Lock()
	r.work = work
	r.mu.Unlock()

	cfgJSON := []byte("{}")
	if len(p.K6Config) > 0 && string(p.K6Config) != "null" {
		var buf bytes.Buffer
		if json.Indent(&buf, p.K6Config, "", "  ") == nil {
			cfgJSON = buf.Bytes()
		}
	}
	if err := os.WriteFile(filepath.Join(r.dir, "config.json"), cfgJSON, 0o644); err != nil {
		return err
	}

	// разбор execution segment и нарезка данных (SPLIT) пропорционально своему сегменту
	segStart, segEnd := Fraction{bigInt(0), bigInt(1)}, Fraction{bigInt(1), bigInt(1)}
	if segRaw := strings.TrimSpace(p.ExecutionSegment); segRaw != "" {
		if segStart, segEnd, err = parseSegment(segRaw); err != nil {
			return err
		}
	}
	segmented := !(segStart.isZero() && segEnd.isOne())

	var notes []string
	if len(p.DataRules) > 0 {
		seenSplit := make(map[string]bool, len(p.DataRules))
		for _, rule := range p.DataRules {
			if !strings.EqualFold(rule.Mode, "SPLIT") {
				continue
			}
			file := filepath.Join(work, filepath.FromSlash(rule.Path))
			rel, e := filepath.Rel(work, file)
			if e != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || strings.HasPrefix(rel, "..") {
				return fmt.Errorf("Файл данных %s не найден в архиве", rule.Path)
			}
			cleanRel := filepath.ToSlash(filepath.Clean(rel))
			if isWindows() {
				cleanRel = strings.ToLower(cleanRel)
			}
			if seenSplit[cleanRel] {
				continue
			}
			if st, e := os.Stat(file); e != nil || st.IsDir() {
				return fmt.Errorf("Файл данных %s не найден в архиве", rule.Path)
			}
			seenSplit[cleanRel] = true
			var total, from, to int64
			if !segmented {
				total, e = countRows(r.ctx, file, rule.HasHeader)
				from, to = 0, total
			} else {
				total, from, to, e = splitData(r.ctx, file, segStart, segEnd, rule.HasHeader)
			}
			if e != nil {
				return e
			}
			if from >= to {
				notes = append(notes, fmt.Sprintf("Данные %s: SPLIT, 0 строк из %d", rule.Path, total))
			} else {
				notes = append(notes, fmt.Sprintf("Данные %s: SPLIT, строки %d..%d из %d", rule.Path, from, to-1, total))
			}
		}
	}

	resolved, err := resolveSecrets(p.Env, p.Secrets)
	if err != nil {
		return err
	}
	env := buildEnv(p, resolved)
	var secretValues []string
	for _, v := range p.Secrets {
		secretValues = append(secretValues, v)
	}
	if p.Prometheus != nil {
		for k, v := range p.Prometheus.Headers {
			if isSecretHeaderName(k) {
				secretValues = append(secretValues, v)
			}
		}
	}
	if st, err := os.Stat(m.cfg.K6Path); err != nil || st.IsDir() {
		return fmt.Errorf("k6 не найден или не исполняемый: %s", m.cfg.K6Path)
	}
	initVus := parseInitialExternallyControlledVus(cfgJSON)
	if segmented {
		initVus = scaleVusBySegment(initVus, segStart, segEnd)
	}
	r.mu.Lock()
	r.env, r.masker, r.notes = env, NewMasker(secretValues), notes
	r.segmented = segmented
	r.lastScaleVus = initVus
	r.mu.Unlock()
	return nil
}

func isSecretHeaderName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "authorization" || low == "proxy-authorization" {
		return true
	}
	return strings.Contains(low, "token") ||
		strings.Contains(low, "key") ||
		strings.Contains(low, "secret") ||
		strings.Contains(low, "pass")
}

func parseInitialExternallyControlledVus(cfgJSON []byte) int {
	var doc struct {
		Scenarios map[string]struct {
			Executor string `json:"executor"`
			Vus      int    `json:"vus"`
		} `json:"scenarios"`
	}
	if json.Unmarshal(cfgJSON, &doc) != nil {
		return 0
	}
	best := 0
	for _, sc := range doc.Scenarios {
		if sc.Executor == "externally-controlled" && sc.Vus > best {
			best = sc.Vus
		}
	}
	return best
}

// download скачивает архив скрипта с ограничением размера maxZipBytes и потоково считает его SHA-256 через io.TeeReader за один проход.
func (m *RunManager) download(ctx context.Context, url, target string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", fmt.Errorf("Не удалось скачать архив скрипта: %w", err)
	}
	resp, err := m.httpc.Do(req)
	if err != nil {
		return "", fmt.Errorf("Не удалось скачать архив скрипта: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("Не удалось скачать архив скрипта: HTTP %d", resp.StatusCode)
	}
	if resp.ContentLength > maxZipBytes {
		return "", fmt.Errorf("Архив скрипта слишком большой (%d байт > %d)", resp.ContentLength, maxZipBytes)
	}
	f, err := os.Create(target)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	written, copyErr := io.Copy(f, io.TeeReader(io.LimitReader(resp.Body, maxZipBytes+1), h))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(target)
		return "", copyErr
	}
	if closeErr != nil {
		_ = os.Remove(target)
		return "", closeErr
	}
	if written > maxZipBytes {
		_ = os.Remove(target)
		return "", fmt.Errorf("Архив скрипта превышает лимит %d байт", maxZipBytes)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// ------------------------------------------------------------------ запуск k6

func (m *RunManager) launch(r *Run) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	m.wg.Add(1)
	m.mu.Unlock()
	defer m.wg.Done()

	r.mu.Lock()
	if r.cancelled || r.state != stPrepared {
		r.mu.Unlock()
		return
	}
	if r.prepTimer != nil {
		r.prepTimer.Stop()
		r.prepTimer = nil
	}
	r.startTimer = nil
	r.state = stStarting
	p, work, env, masker, notes := r.prep, r.work, r.env, r.masker, r.notes
	r.mu.Unlock()

	summary := filepath.Join(r.dir, "summary.json")
	var outR, outW, errR, errW *os.File
	var err error
	hasLiveSrv := false
	usingProxy := false

	if strings.EqualFold(filepath.ToSlash(p.Entrypoint), "__admin/k6lab-live.js") {
		liveSrv, lerr := StartLivePlanServer(extractInitialLivePlan(p.K6Config))
		if lerr != nil {
			err = fmt.Errorf("не удалось запустить локальный контроллер живого плана: %w", lerr)
			goto failed
		}
		r.mu.Lock()
		r.liveSrv = liveSrv
		hasLiveSrv = true
		cancelledBeforeStart := r.cancelled
		r.mu.Unlock()
		if cancelledBeforeStart {
			m.finishCancelledBeforeStart(r)
			return
		}
		envCopy := make(map[string]string, len(env)+1)
		for k, v := range env {
			envCopy[k] = v
		}
		envCopy["K6LAB_LIVE_CTRL_URL"] = liveSrv.URL
		env = envCopy
	}

	if pr := p.Prometheus; pr != nil && strings.TrimSpace(pr.URL) != "" &&
		(pr.ClassicHistograms || len(pr.AllowMetrics) > 0 || len(pr.KeepHistograms) > 0 || hasLiveSrv) {
		// k6 шлёт метрики локальному приёмнику: фильтрация allowMetrics/keepHistograms и (при classicHistograms) перевод в классические корзины.
		// Параметры classic и allow передаются ДО старта приёма запросов.
		var customTagKeys []string
		for k := range p.Tags {
			if k != "scenario" && strings.TrimSpace(k) != "" {
				customTagKeys = append(customTagKeys, k)
			}
		}
		proxy, perr := StartRWProxyWithOpts(pr.URL, pr.Headers, pr.ClassicHistograms, pr.AllowMetrics, pr.KeepHistograms, customTagKeys...)
		if perr != nil {
			err = fmt.Errorf("не удалось запустить приёмник метрик: %w", perr)
			goto failed
		}
		r.mu.Lock()
		r.proxy = proxy
		cancelledBeforeStart := r.cancelled
		r.mu.Unlock()
		if cancelledBeforeStart {
			m.finishCancelledBeforeStart(r)
			return
		}
		usingProxy = true
		env = withProxyEnv(env, proxy.URL, pr.ClassicHistograms)
		if pr.ClassicHistograms {
			notes = append(notes, "Метрики k6 идут через локальный приёмник агента: native histograms -> классические (_bucket{le}) для Prometheus")
		} else {
			notes = append(notes, "Метрики k6 идут через локальный приёмник агента: фильтрация метрик в NATIVE-режиме для Prometheus")
		}
		if len(pr.AllowMetrics) > 0 {
			notes = append(notes, "В Prometheus отправляются только метрики: "+strings.Join(pr.AllowMetrics, ", "))
		}
		if len(pr.KeepHistograms) > 0 {
			notes = append(notes, "В Prometheus отправляются только гистограммы: "+strings.Join(pr.KeepHistograms, ", "))
		}
	}

	{
		lps := p.LogLinesPerSecond
		if lps <= 0 {
			lps = 200
		}
		logs := NewLogBatcher(p.RunID, lps, masker, m.emit)
		for _, n := range notes {
			logs.Add("agent", n)
		}
		r.mu.Lock()
		r.logs = logs
		cancelledBeforeStart := r.cancelled
		r.mu.Unlock()
		if cancelledBeforeStart {
			m.finishCancelledBeforeStart(r)
			return
		}

		outR, outW, err = os.Pipe()
		if err == nil {
			errR, errW, err = os.Pipe()
		}
		if err != nil {
			goto failed
		}

		// Резервируем порт REST API k6 непосредственно перед cmd.Start() (после привязки liveSrv и RWProxy на 127.0.0.1:0),
		// чтобы собственные эфемерные сокеты агента не перехватили зарезервированный порт.
		port, perr := m.reservePort(p.K6ApiPort)
		if perr != nil {
			err = perr
			goto failed
		}
		r.mu.Lock()
		r.apiPort = port
		cancelledBeforeStart = r.cancelled
		r.mu.Unlock()
		if cancelledBeforeStart {
			_ = outR.Close()
			_ = outW.Close()
			_ = errR.Close()
			_ = errW.Close()
			m.finishCancelledBeforeStart(r)
			return
		}

		args := buildArgs(p, filepath.Join(r.dir, "config.json"), summary, port)
		cmd := exec.Command(m.cfg.K6Path, args...)
		cmd.Dir = work
		cmd.Env = buildCmdEnv(os.Environ(), env, usingProxy)
		configureCmd(cmd)
		cmd.Stdout = outW
		cmd.Stderr = errW
		err = cmd.Start()
		_ = outW.Close()
		outW = nil
		_ = errW.Close()
		errW = nil
		if err != nil {
			goto failed
		}

		pid := int64(cmd.Process.Pid)
		_ = os.WriteFile(filepath.Join(r.dir, "k6.pid"), []byte(strconv.FormatInt(pid, 10)+"\n"), 0o644)
		pollStop := make(chan struct{})
		pollDone := make(chan struct{})

		r.eventMu.Lock()
		r.mu.Lock()
		r.cmd = cmd
		r.pollStop = pollStop
		r.pollDone = pollDone
		cancelledMeanwhile := r.cancelled
		stopSoft := cancelledMeanwhile && r.stopRequested && !r.aborted
		if stopSoft {
			r.state = stStopping
		} else {
			r.state = stRunning
		}
		r.mu.Unlock()

		m.emit(func(seq int64) any {
			return Status{Type: "STATUS", Seq: seq, Ts: nowMs(), RunID: r.id, State: stRunning, Pid: &pid}
		})
		if stopSoft {
			m.emit(func(seq int64) any {
				return Status{Type: "STATUS", Seq: seq, Ts: nowMs(), RunID: r.id, State: stStopping, Pid: &pid}
			})
		}
		r.eventMu.Unlock()

		if cancelledMeanwhile {
			if stopSoft {
				if ierr := interruptProcessGroup(cmd); ierr != nil {
					_ = killProcessGroup(cmd)
				} else {
					m.armStopEscalation(r, cmd)
				}
			} else {
				_ = killProcessGroup(cmd) // ABORT или CANCEL_PREPARE успел прийти во время старта k6
			}
		}
		logf("run %s: k6 запущен, pid %d", r.id, pid)
		var pipeWg sync.WaitGroup
		pipeWg.Add(2)
		go pump(&pipeWg, logs, outR, "stdout")
		go pump(&pipeWg, logs, errR, "stderr")
		go m.poll(r, pollStop, pollDone)
		m.wg.Add(1) // безопасно: счётчик m.wg >= 1 до выхода из launch
		go m.awaitExit(r, cmd, &pipeWg, outR, errR, summary, pollDone)
		return
	}

failed:
	for _, f := range []*os.File{outR, outW, errR, errW} {
		if f != nil {
			_ = f.Close()
		}
	}
	logf("Не удалось запустить k6 для run %s: %v", r.id, err)
	code := 127
	r.mu.Lock()
	r.stopTimersLocked()
	if r.cancel != nil {
		r.cancel()
	}
	logs := r.logs
	r.logs = nil
	proxy := r.proxy
	r.proxy = nil
	liveSrv := r.liveSrv
	r.liveSrv = nil
	r.mu.Unlock()
	m.releasePort(r)
	if liveSrv != nil {
		liveSrv.Close()
	}
	if proxy != nil {
		proxy.Close()
	}
	if logs != nil {
		logs.Add("agent", fmt.Sprintf("Не удалось запустить k6: %v", err))
		logs.Close()
	}
	_ = os.RemoveAll(r.dir)
	r.eventMu.Lock()
	r.mu.Lock()
	alreadyExited := r.state == stExited
	r.state, r.exitCode = stExited, &code
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()
	if !alreadyExited {
		m.emitFinal(r, func(seq int64) any { return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 127} })
	}
	r.eventMu.Unlock()
	m.scheduleCleanup(r)
}

func (m *RunManager) finishCancelledBeforeStart(r *Run) {
	r.mu.Lock()
	r.stopTimersLocked()
	if r.cancel != nil {
		r.cancel()
	}
	logs := r.logs
	r.logs = nil
	proxy := r.proxy
	r.proxy = nil
	liveSrv := r.liveSrv
	r.liveSrv = nil
	r.mu.Unlock()
	m.releasePort(r)
	if liveSrv != nil {
		liveSrv.Close()
	}
	if proxy != nil {
		proxy.Close()
	}
	if logs != nil {
		logs.Close()
	}
	_ = os.RemoveAll(r.dir)

	r.eventMu.Lock()
	r.mu.Lock()
	alreadyExited := r.state == stExited
	r.state = stExited
	aborted := r.aborted
	stopReq := r.stopRequested
	if aborted {
		code := 137
		r.exitCode = &code
	} else if stopReq {
		code := 0
		r.exitCode = &code
	}
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()

	if !alreadyExited && aborted {
		m.emitFinal(r, func(seq int64) any {
			return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 137, Signal: strp("SIGKILL")}
		})
		r.eventMu.Unlock()
		m.scheduleCleanup(r)
	} else if !alreadyExited && stopReq {
		m.emitFinal(r, func(seq int64) any {
			return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 0, Signal: strp("CANCELLED")}
		})
		r.eventMu.Unlock()
		m.scheduleCleanup(r)
	} else {
		r.eventMu.Unlock()
		if !alreadyExited {
			m.remove(r)
		}
	}
}

const maxLogLineBytes = 64 * 1024

func pump(wg *sync.WaitGroup, logs *LogBatcher, in io.Reader, stream string) {
	defer wg.Done()
	rd := bufio.NewReaderSize(in, maxLogLineBytes)
	for {
		line, ok, err := readBoundedLine(rd, maxLogLineBytes)
		if ok {
			logs.Add(stream, line)
		}
		if err != nil {
			return
		}
	}
}

// readBoundedLine читает строку с ограничением памяти до maxBytes байт на строку, дренируя остаток сверх лимита до '\n' без аллокаций.
func readBoundedLine(rd *bufio.Reader, maxBytes int) (line string, hasLine bool, err error) {
	if maxBytes < 1 {
		maxBytes = 1
	}
	frag, err := rd.ReadSlice('\n')
	if err != bufio.ErrBufferFull {
		if err != nil && len(frag) == 0 {
			return "", false, err
		}
		trimmed := trimCRLF(frag)
		if len(trimmed) <= maxBytes {
			return string(trimmed), true, err
		}
		return truncateUTF8(trimmed[:maxBytes]) + "…", true, err
	}

	capHint := len(frag)
	if capHint > maxBytes {
		capHint = maxBytes
	}
	buf := make([]byte, 0, capHint)
	truncated := false
	if len(frag) <= maxBytes {
		buf = append(buf, frag...)
	} else {
		buf = append(buf, frag[:maxBytes]...)
		truncated = true
	}

	for err == bufio.ErrBufferFull {
		frag, err = rd.ReadSlice('\n')
		if len(buf) < maxBytes {
			rem := maxBytes - len(buf)
			if len(frag) <= rem {
				buf = append(buf, frag...)
			} else if err != bufio.ErrBufferFull && len(trimCRLF(frag)) <= rem {
				buf = append(buf, trimCRLF(frag)...)
			} else {
				buf = append(buf, frag[:rem]...)
				truncated = true
			}
		} else if err == bufio.ErrBufferFull || len(trimCRLF(frag)) > 0 {
			truncated = true
		}
	}

	buf = trimCRLF(buf)
	if truncated {
		return truncateUTF8(buf) + "…", true, err
	}
	return string(buf), true, err
}

func trimCRLF(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r') {
		b = b[:len(b)-1]
	}
	return b
}

func truncateUTF8(b []byte) string {
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return string(b)
}

func (m *RunManager) poll(r *Run, stop <-chan struct{}, done chan<- struct{}) {
	defer close(done)
	pollCtx, cancelPoll := context.WithCancel(r.runCtx())
	defer cancelPoll()
	go func() {
		select {
		case <-stop:
			cancelPoll()
		case <-pollCtx.Done():
		}
	}()

	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	var lastIt, lastDr int64
	for {
		select {
		case <-t.C:
			st := r.getState()
			if st != stRunning && st != stStopping {
				return
			}
			api, err := r.apiClient()
			if err != nil {
				continue
			}
			s, err := api.StatusContext(pollCtx)
			if err != nil {
				if pollCtx.Err() != nil {
					return
				}
				continue // API ещё не поднялось или k6 завершается - пропускаем такт
			}
			if v, cerr := api.CounterContext(pollCtx, "iterations"); cerr == nil && v >= lastIt {
				lastIt = v
			} else if pollCtx.Err() != nil {
				return
			}
			if v, cerr := api.CounterContext(pollCtx, "dropped_iterations"); cerr == nil && v >= lastDr {
				lastDr = v
			} else if pollCtx.Err() != nil {
				return
			}
			it, dr := lastIt, lastDr

			r.eventMu.Lock()
			r.mu.Lock()
			curState := r.state
			softPaused := r.softPaused
			r.mu.Unlock()
			if curState != stRunning && curState != stStopping {
				r.eventMu.Unlock()
				return
			}
			paused := s.Paused || softPaused
			text := "running"
			if !s.Running {
				text = "stopped"
			} else if paused {
				text = "paused"
			}
			m.emit(func(seq int64) any {
				return K6Status{Type: "K6_STATUS", Seq: seq, Ts: nowMs(), RunID: r.id, Vus: s.Vus, VusMax: s.VusMax, Iterations: it,
					DroppedIterations: dr, Status: text, Paused: paused, Running: s.Running}
			})
			r.eventMu.Unlock()
		case <-stop:
			return
		case <-pollCtx.Done():
			return
		}
	}
}

func readSummaryBounded(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if st, serr := f.Stat(); serr == nil && st.Size() > maxBytes {
		return nil, fmt.Errorf("размер summary.json (%d байт) превышает лимит %d байт", st.Size(), maxBytes)
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > maxBytes {
		return nil, fmt.Errorf("размер summary.json превышает лимит %d байт", maxBytes)
	}
	return b, nil
}

func (m *RunManager) awaitExit(r *Run, cmd *exec.Cmd, wg *sync.WaitGroup, outR, errR *os.File, summaryFile string, pollDone <-chan struct{}) {
	defer m.wg.Done()
	// Сначала ждём завершения процесса k6 (cmd.Stdout/Stderr переданы как *os.File, поэтому Wait не дедлочится на унаследованных пайпах)
	_ = cmd.Wait()
	code, sig := exitInfo(cmd)
	// Зачищаем оставшиеся дочерние процессы в группе (-pgid), порождённые расширениями k6
	_ = killProcessGroup(cmd)
	_ = os.Remove(filepath.Join(r.dir, "k6.pid"))
	donePipe := make(chan struct{})
	go func() {
		wg.Wait()
		close(donePipe)
	}()
	select {
	case <-donePipe:
	case <-time.After(5 * time.Second):
		logf("run %s: таймаут закрытия stdout/stderr после завершения k6", r.id)
		_ = outR.Close()
		_ = errR.Close()
		<-donePipe
	}
	_ = outR.Close()
	_ = errR.Close()

	r.mu.Lock()
	r.stopTimersLocked()
	if r.cancel != nil {
		r.cancel()
	}
	if r.pollStop != nil {
		close(r.pollStop)
		r.pollStop = nil
	}
	proxy := r.proxy
	r.proxy = nil
	liveSrv := r.liveSrv
	r.liveSrv = nil
	logs := r.logs
	r.logs = nil
	r.mu.Unlock()

	// Дожидаемся завершения горутины poll до отправки SUMMARY и EXIT, чтобы K6_STATUS не прилетел после EXIT
	if pollDone != nil {
		<-pollDone
	}

	if liveSrv != nil {
		liveSrv.Close()
	}
	if proxy != nil {
		// Graceful shutdown прокси (до 20 с) сам дождётся активных запросов в Prometheus и сразу вернётся, если их нет
		proxy.Close()
		logf("run %s: приёмник метрик: гистограмм преобразовано %d, запросов в Prometheus %d, ошибок %d", r.id,
			proxy.Converted.Load(), proxy.Forwarded.Load(), proxy.Failed.Load())
	}
	if logs != nil {
		logs.Close()
		if d := logs.TotalDropped(); d > 0 {
			logf("run %s: отброшено %d строк лога по лимиту", r.id, d)
		}
	}
	// summary (--summary-export): кумулятивные перцентили, только справочно (ограничено <= 3 МБ)
	var validSummary json.RawMessage
	if b, serr := readSummaryBounded(summaryFile, maxSummaryBytes); serr == nil && json.Valid(b) {
		validSummary = json.RawMessage(b)
	} else if serr != nil && !errors.Is(serr, os.ErrNotExist) {
		logf("run %s: summary.json пропущен: %v", r.id, serr)
	}
	if r.dir != "" {
		_ = os.RemoveAll(r.dir)
	}

	r.eventMu.Lock()
	r.mu.Lock()
	aborted, stopReq := r.aborted, r.stopRequested
	r.state = stExited
	r.exitCode = &code
	r.scrubSecretsAndCmdLocked()
	r.mu.Unlock()

	if len(validSummary) > 0 {
		m.emit(func(seq int64) any {
			return Summary{Type: "SUMMARY", Seq: seq, Ts: nowMs(), RunID: r.id, Summary: validSummary}
		})
	}
	var signal *string
	if aborted {
		signal = strp("SIGKILL")
	} else if sig > 0 && !stopReq {
		signal = strp(fmt.Sprintf("SIG%d", sig))
	}
	m.emitFinal(r, func(seq int64) any {
		return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: code, Signal: signal}
	})
	r.eventMu.Unlock()

	logf("run %s: k6 завершился с кодом %d", r.id, code)
	m.scheduleCleanup(r)
}

// exitInfo: код выхода (для убитого сигналом - 128+N) и номер сигнала.
func exitInfo(cmd *exec.Cmd) (code int, sig int) {
	ps := cmd.ProcessState
	if ps == nil {
		return -1, 0
	}
	if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal()), int(ws.Signal())
	}
	return ps.ExitCode(), 0
}

func (m *RunManager) scheduleCleanup(r *Run) {
	m.releasePort(r)
	m.scheduleCleanupAfter(r, m.cleanupDelay, true)
}

func (m *RunManager) scheduleCleanupAfter(r *Run, delay time.Duration, removeDir bool) {
	m.mu.Lock()
	if m.shuttingDown {
		m.mu.Unlock()
		return
	}
	if prev, ok := m.cleanupTimers[r]; ok {
		prev.Stop()
	}
	var t *time.Timer
	t = time.AfterFunc(delay, func() {
		m.mu.Lock()
		j := m.journal
		shuttingDown := m.shuttingDown
		stillTracked := m.runs[r.id] == r
		retryDelay := m.cleanupRetryDelay
		if m.cleanupTimers[r] == t {
			delete(m.cleanupTimers, r)
		}
		m.mu.Unlock()
		if shuttingDown || !stillTracked {
			return
		}
		if r.isPrepActive() {
			m.scheduleCleanupAfter(r, retryDelay, false)
			return
		}
		if removeDir && r.dir != "" {
			_ = os.RemoveAll(r.dir)
		}
		if m.hasUnackedEvents(r, j) {
			// Пока события этого run (включая EXIT) не подтверждены ACK, сохраняем его в m.runs для HELLO при реконнекте
			m.scheduleCleanupAfter(r, retryDelay, false)
			return
		}
		m.remove(r)
	})
	m.cleanupTimers[r] = t
	m.mu.Unlock()
}

func (m *RunManager) armStopEscalation(r *Run, cmd *exec.Cmd) {
	m.mu.Lock()
	timeout := m.stopKillTimeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	shuttingDown := m.shuttingDown
	m.mu.Unlock()
	if shuttingDown {
		return
	}
	r.mu.Lock()
	if r.state == stExited || r.stopTimer != nil {
		r.mu.Unlock()
		return
	}
	r.stopTimer = time.AfterFunc(timeout, func() {
		r.mu.Lock()
		stillStopping := r.state == stStopping && r.cmd == cmd
		r.mu.Unlock()
		if stillStopping {
			logf("run %s: процесс k6 не завершился за %v после SIGINT, эскалация в SIGKILL", r.id, timeout)
			_ = killProcessGroup(cmd)
		}
	})
	r.mu.Unlock()
}

// stop - graceful: SIGINT группе процессов (k6 корректно завершает итерации и пушит метрики) с эскалацией через 60 с в SIGKILL.
func (m *RunManager) stop(r *Run) error {
	r.eventMu.Lock()
	r.mu.Lock()
	cmd := r.cmd
	state := r.state
	alive := cmd != nil && cmd.Process != nil && state != stExited
	if !alive {
		if state == stPreparing || state == stPrepared {
			// остановка до старта: отменяем подготовку/таймер; сервер ждёт EXIT каждого генератора
			r.cancelled = true
			r.stopRequested = true
			r.stopTimersLocked()
			if r.cancel != nil {
				r.cancel()
			}
			code := 0
			r.state = stExited
			r.exitCode = &code
			if state == stPrepared {
				r.scrubSecretsAndCmdLocked()
			}
			r.mu.Unlock()
			if state == stPrepared {
				_ = os.RemoveAll(r.dir)
			}
			m.emitFinal(r, func(seq int64) any {
				return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 0, Signal: strp("CANCELLED")}
			})
			r.eventMu.Unlock()
			m.scheduleCleanup(r)
			return nil
		}
		if state == stStarting {
			r.cancelled = true
			r.stopRequested = true
			r.stopTimersLocked()
		}
		r.mu.Unlock()
		r.eventMu.Unlock()
		return nil
	}
	alreadyStopping := state == stStopping
	r.stopRequested = true
	r.state = stStopping
	r.mu.Unlock()
	if !alreadyStopping {
		pid := int64(cmd.Process.Pid)
		m.emit(func(seq int64) any {
			return Status{Type: "STATUS", Seq: seq, Ts: nowMs(), RunID: r.id, State: stStopping, Pid: &pid}
		})
	}
	r.eventMu.Unlock()
	if err := interruptProcessGroup(cmd); err != nil {
		return killProcessGroup(cmd)
	}
	m.armStopEscalation(r, cmd)
	return nil
}

// abort - принудительная остановка (SIGKILL всей группе процессов) в любом состоянии, включая PREPARING/PREPARED/STARTING.
func (m *RunManager) abort(r *Run) {
	r.eventMu.Lock()
	r.mu.Lock()
	cmd := r.cmd
	state := r.state
	alive := cmd != nil && cmd.Process != nil && state != stExited
	if !alive {
		if state == stPreparing || state == stPrepared {
			r.cancelled = true
			r.aborted = true
			r.stopTimersLocked()
			if r.cancel != nil {
				r.cancel()
			}
			code := 137
			r.state = stExited
			r.exitCode = &code
			if state == stPrepared {
				r.scrubSecretsAndCmdLocked()
			}
			r.mu.Unlock()
			if state == stPrepared {
				_ = os.RemoveAll(r.dir)
			}
			m.emitFinal(r, func(seq int64) any {
				return Exit{Type: "EXIT", Seq: seq, Ts: nowMs(), RunID: r.id, Code: 137, Signal: strp("SIGKILL")}
			})
			r.eventMu.Unlock()
			m.scheduleCleanup(r)
			return
		}
		if state == stStarting {
			r.cancelled = true
			r.aborted = true
			r.stopTimersLocked()
		}
		r.mu.Unlock()
		r.eventMu.Unlock()
		return
	}
	r.aborted = true
	if r.stopTimer != nil {
		r.stopTimer.Stop()
		r.stopTimer = nil
	}
	r.mu.Unlock()
	r.eventMu.Unlock()
	_ = killProcessGroup(cmd)
}

func (r *Run) killQuietly() {
	r.mu.Lock()
	cmd := r.cmd
	r.mu.Unlock()
	_ = killProcessGroup(cmd)
}

// ------------------------------------------------------------------ командная строка и окружение k6

var secretRef = regexp.MustCompile(`\$\{secret:([A-Za-z0-9_.-]+)\}`)

func isEffectiveSegment(segRaw string) bool {
	seg := strings.TrimSpace(segRaw)
	if seg == "" {
		return false
	}
	segStart, segEnd, err := parseSegment(seg)
	if err != nil {
		return false
	}
	return !(segStart.isZero() && segEnd.isOne())
}

func buildArgs(p Prepare, config, summary string, apiPort int) []string {
	a := []string{"run", "--quiet", "--no-color", "--config", config}
	if seg := strings.TrimSpace(p.ExecutionSegment); isEffectiveSegment(seg) {
		a = append(a, "--execution-segment", seg)
		if s := strings.TrimSpace(p.ExecutionSegmentSequence); s != "" {
			a = append(a, "--execution-segment-sequence", s)
		}
	}
	if p.Prometheus != nil && strings.TrimSpace(p.Prometheus.URL) != "" {
		a = append(a, "--out", "experimental-prometheus-rw")
	}
	keys := make([]string, 0, len(p.Tags))
	for k := range p.Tags {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if k == "scenario" || strings.TrimSpace(k) == "" { // системный тег scenario (= операция) не переопределяем
			continue
		}
		a = append(a, "--tag", k+"="+p.Tags[k])
	}
	// дополнительные флаги k6 (отладка и т.п.): сервер отправляет только значения из своего фиксированного списка,
	// агент дополнительно пропускает всё, что не похоже на длинный флаг
	for _, f := range p.K6Flags {
		if strings.HasPrefix(f, "--") && !strings.ContainsAny(f, " \t\r\n") {
			a = append(a, f)
		}
	}
	return append(a, "--address", fmt.Sprintf("127.0.0.1:%d", apiPort), "--summary-export", summary, p.Entrypoint)
}

func buildEnv(p Prepare, resolved map[string]string) map[string]string {
	env := map[string]string{}
	for k, v := range resolved {
		env[k] = v
	}
	env["K6_NO_USAGE_REPORT"] = "true"
	env["K6_NO_VERSION_CHECK"] = "true"
	// у генераторов нет интернета: k6 не должен пытаться докачивать расширения (зависание на старте)
	env["K6_AUTO_EXTENSION_RESOLUTION"] = "false"
	if pr := p.Prometheus; pr != nil && strings.TrimSpace(pr.URL) != "" {
		env["K6_PROMETHEUS_RW_SERVER_URL"] = pr.URL
		env["K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM"] = fmt.Sprintf("%t", pr.TrendAsNativeHistogram)
		push := pr.PushInterval
		if push == "" {
			push = "5s"
		}
		env["K6_PROMETHEUS_RW_PUSH_INTERVAL"] = push
		for k, v := range pr.Headers {
			env["K6_PROMETHEUS_RW_HEADERS_"+k] = v
		}
	}
	return env
}

// resolveSecrets подставляет ${secret:NAME}; неизвестный секрет - ошибка (PREPARE_FAILED).
func resolveSecrets(env, secrets map[string]string) (map[string]string, error) {
	out := map[string]string{}
	for k, v := range env {
		var failed string
		res := secretRef.ReplaceAllStringFunc(v, func(m string) string {
			name := secretRef.FindStringSubmatch(m)[1]
			s, ok := secrets[name]
			if !ok {
				failed = name
				return m
			}
			return s
		})
		if failed != "" {
			return nil, fmt.Errorf("Секрет %s не передан агенту (env %s)", failed, k)
		}
		out[k] = res
	}
	return out, nil
}

// ------------------------------------------------------------------ утилиты

const (
	k6ReservedPortMin = 6565
	k6ReservedPortMax = 6800
	k6ApiPortMin      = 16565
	k6ApiPortMax      = 26565
)

// reservePort выбирает свободный порт на loopback (сначала preferred >= 1024, затем зарезервированный ядром диапазон 6565..6800,
// затем 16565..26565 и резервный :0) и резервирует его под m.mu до завершения запуска, исключая TOCTOU-коллизию.
func (m *RunManager) reservePort(preferred int) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	tryBind := func(port int) bool {
		if m.usedPorts[port] {
			return false
		}
		var lockLn net.Listener
		if port >= 1024 && port <= 29150 {
			var lerr error
			lockLn, lerr = net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port+20001))
			if lerr != nil {
				return false
			}
		}
		l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			if lockLn != nil {
				_ = lockLn.Close()
			}
			return false
		}
		_ = l.Close()
		m.usedPorts[port] = true
		if lockLn != nil {
			m.portLocks[port] = lockLn
		}
		return true
	}
	if preferred >= 1024 && preferred <= 65535 {
		if tryBind(preferred) {
			return preferred, nil
		}
	}
	scanRange := func(minPort, maxPort int) (int, bool) {
		span := maxPort - minPort + 1
		start := rand.Intn(span)
		for i := 0; i < span; i++ {
			port := minPort + (start+i)%span
			if tryBind(port) {
				return port, true
			}
		}
		return 0, false
	}
	if port, ok := scanRange(k6ReservedPortMin, k6ReservedPortMax); ok {
		return port, nil
	}
	if port, ok := scanRange(k6ApiPortMin, k6ApiPortMax); ok {
		return port, nil
	}
	for attempt := 0; attempt < 8; attempt++ {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return 0, fmt.Errorf("Не нашёлся свободный порт для REST API k6: %w", err)
		}
		port := l.Addr().(*net.TCPAddr).Port
		_ = l.Close()
		if !m.usedPorts[port] {
			m.usedPorts[port] = true
			return port, nil
		}
	}
	return 0, fmt.Errorf("Не нашёлся свободный порт для REST API k6")
}

var drivePrefixRe = regexp.MustCompile(`^[A-Za-z]:`)

const (
	maxZipEntries = 50000
	maxZipBytes   = int64(2) << 30
)

type ctxChunkReader struct {
	ctx   context.Context
	r     io.Reader
	since int
}

func (cr *ctxChunkReader) Read(p []byte) (int, error) {
	if cr.since >= cancelCheckChunkBytes {
		cr.since = 0
		if err := cr.ctx.Err(); err != nil {
			return 0, err
		}
	}
	n, err := cr.r.Read(p)
	cr.since += n
	if err == nil && cr.since >= cancelCheckChunkBytes {
		cr.since = 0
		if cerr := cr.ctx.Err(); cerr != nil {
			return n, cerr
		}
	}
	return n, err
}

// extractZip - безопасная распаковка: без абсолютных путей и .., с лимитами числа файлов, размера и проверкой отмены контекста.
func extractZip(ctx context.Context, archive, dest string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	zr, err := zip.OpenReader(archive)
	if err != nil {
		return fmt.Errorf("архив скрипта не читается: %w", err)
	}
	defer zr.Close()
	root, err := filepath.Abs(dest)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	if len(zr.File) > maxZipEntries {
		return fmt.Errorf("В архиве слишком много файлов")
	}
	var total int64
	for _, e := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.ReplaceAll(e.Name, "\\", "/")
		for strings.HasPrefix(name, "./") {
			name = name[2:]
		}
		bad := name == "" || strings.HasPrefix(name, "/") || drivePrefixRe.MatchString(name)
		for _, seg := range strings.Split(name, "/") {
			if seg == ".." {
				bad = true
			}
		}
		if bad {
			return fmt.Errorf("Недопустимый путь в архиве: %s", e.Name)
		}
		target := filepath.Join(root, filepath.FromSlash(name))
		if rel, err := filepath.Rel(root, target); err != nil || strings.HasPrefix(rel, "..") {
			return fmt.Errorf("Недопустимый путь в архиве: %s", e.Name)
		}
		if e.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := e.Open()
		if err != nil {
			return err
		}
		out, err := os.Create(target)
		if err != nil {
			rc.Close()
			return err
		}
		n, copyErr := io.Copy(out, &ctxChunkReader{ctx: ctx, r: io.LimitReader(rc, maxZipBytes-total+1)})
		closeErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		total += n
		if total > maxZipBytes {
			return fmt.Errorf("Архив слишком большой после распаковки")
		}
	}
	return ctx.Err()
}

func nowMs() int64 { return time.Now().UnixMilli() }

// withProxyEnv направляет remote write k6 в локальный приёмник агента; заголовки аутентификации добавляет приёмник.
func withProxyEnv(env map[string]string, url string, classicHistograms bool) map[string]string {
	out := map[string]string{}
	for k, v := range env {
		if strings.HasPrefix(k, "K6_PROMETHEUS_RW_HEADERS_") {
			continue
		}
		out[k] = v
	}
	out["K6_PROMETHEUS_RW_SERVER_URL"] = url
	if classicHistograms {
		out["K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM"] = "true"
	}
	return out
}

// buildCmdEnv формирует окружение процесса k6 без дубликатов ключей (регистронезависимо на Windows, точно на Unix),
// при работе через локальный RWProxy вычищает унаследованные от хоста K6_PROMETHEUS_RW_HEADERS_* и добавляет overrides в отсортированном порядке.
func buildCmdEnv(base []string, overrides map[string]string, usingProxy bool) []string {
	return buildCmdEnvForOS(base, overrides, usingProxy, isWindows())
}

func buildCmdEnvForOS(base []string, overrides map[string]string, usingProxy, caseInsensitive bool) []string {
	normKey := func(k string) string {
		if caseInsensitive {
			return strings.ToUpper(k)
		}
		return k
	}
	overridden := make(map[string]bool, len(overrides))
	for k := range overrides {
		overridden[normKey(k)] = true
	}
	out := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		key := envEntryKey(entry)
		nk := normKey(key)
		if usingProxy && strings.HasPrefix(nk, "K6_PROMETHEUS_RW_HEADERS_") {
			continue
		}
		if overridden[nk] {
			continue
		}
		out = append(out, entry)
	}
	if len(overrides) > 0 {
		keys := make([]string, 0, len(overrides))
		for k := range overrides {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			out = append(out, k+"="+overrides[k])
		}
	}
	return out
}

func envEntryKey(entry string) string {
	if strings.HasPrefix(entry, "=") {
		if idx := strings.IndexByte(entry[1:], '='); idx >= 0 {
			return entry[:1+idx]
		}
		return entry
	}
	if idx := strings.IndexByte(entry, '='); idx >= 0 {
		return entry[:idx]
	}
	return entry
}
