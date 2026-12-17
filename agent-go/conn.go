package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

var version = "go-dev" // задаётся при сборке: -ldflags "-X main.version=..."

const (
	replayBatchItems = 64
	replayBatchBytes = 512 * 1024
)

var errSessionClosed = errors.New("соединение закрыто во время синхронизации журнала")

type queuedCmd struct {
	typ  string
	data []byte
}

// Conn - WebSocket-соединение с сервером. Инициирует агент; при обрыве переподключается с exponential backoff.
// Работа k6 от состояния связи не зависит.
type Conn struct {
	cfg     *Config
	journal *Journal
	runs    *RunManager
	metrics *SystemMetrics
	backoff *Backoff

	emitMu   sync.Mutex // сериализует Emit и завершающий хвост replay для строгого порядка seq
	wsMu     sync.Mutex // узкая блокировка сокета ws (HEARTBEAT/PONG/CMD_ACK не ждут диска журнала)
	ws       *websocket.Conn // публикуется только ПОСЛЕ завершения потокового реплея (для Emit)
	wsActive *websocket.Conn // публикуется сразу после отправки HELLO (для PONG/HEARTBEAT/CMD_ACK/Close)

	recMu  sync.Mutex // защищает дедупликацию cmdId
	recent []string
	recSet map[string]bool

	cmdMu      sync.Mutex // гарантирует строгий порядок исполнения команд
	cmdQMu     sync.Mutex
	cmdQueue   []queuedCmd
	cmdClosed  bool
	cmdWake    chan struct{}
	cmdStop    chan struct{}
	cmdDone    chan struct{}
	workerOnce sync.Once
	closeOnce  sync.Once

	ackTarget atomic.Int64
	ackWake   chan struct{}
	ackStop   chan struct{}
	ackDone   chan struct{}
	ackOnce   sync.Once

	k6mu       sync.Mutex
	k6ver      *string
	k6haveStat bool
	k6modTime  time.Time
	k6size     int64
	k6path     string
	k6checked  time.Time
}

func NewConn(cfg *Config, j *Journal, runs *RunManager, metrics *SystemMetrics) *Conn {
	if runs != nil && j != nil {
		runs.SetJournal(j)
	}
	return &Conn{
		cfg:     cfg,
		journal: j,
		runs:    runs,
		metrics: metrics,
		backoff: NewBackoff(cfg.ReconnectMin, cfg.ReconnectMax),
		recSet:  map[string]bool{},
		cmdWake: make(chan struct{}, 1),
		cmdStop: make(chan struct{}),
		cmdDone: make(chan struct{}),
		ackWake: make(chan struct{}, 1),
		ackStop: make(chan struct{}),
		ackDone: make(chan struct{}),
	}
}

func (c *Conn) startAckWorker() {
	go func() {
		defer close(c.ackDone)
		var lastApplied int64
		for {
			target := c.ackTarget.Load()
			if target > lastApplied {
				if c.journal != nil {
					c.journal.Ack(target)
				}
				lastApplied = target
				continue
			}
			select {
			case <-c.ackWake:
			case <-c.ackStop:
				if target := c.ackTarget.Load(); target > lastApplied && c.journal != nil {
					c.journal.Ack(target)
				}
				return
			}
		}
	}()
}

func (c *Conn) enqueueAck(upTo int64) {
	if upTo <= 0 || c.journal == nil {
		return
	}
	c.ackOnce.Do(c.startAckWorker)
	for {
		cur := c.ackTarget.Load()
		if upTo <= cur {
			return
		}
		if c.ackTarget.CompareAndSwap(cur, upTo) {
			break
		}
	}
	select {
	case c.ackWake <- struct{}{}:
	default:
	}
}

func (c *Conn) flushPendingAck() {
	if c.journal == nil {
		return
	}
	if target := c.ackTarget.Load(); target > 0 {
		c.journal.Ack(target)
	}
}

func (c *Conn) startCommandWorker() {
	go func() {
		defer close(c.cmdDone)
		for {
			c.cmdQMu.Lock()
			if c.cmdClosed {
				c.cmdQueue = nil
				c.cmdQMu.Unlock()
				return
			}
			if len(c.cmdQueue) > 0 {
				item := c.cmdQueue[0]
				c.cmdQueue[0] = queuedCmd{}
				c.cmdQueue = c.cmdQueue[1:]
				if len(c.cmdQueue) == 0 {
					c.cmdQueue = nil
				}
				c.cmdQMu.Unlock()
				c.handleCommand(item.typ, item.data)
				continue
			}
			c.cmdQMu.Unlock()
			select {
			case <-c.cmdWake:
			case <-c.cmdStop:
			}
		}
	}()
}

func (c *Conn) enqueueCommand(typ string, data []byte) {
	c.workerOnce.Do(c.startCommandWorker)
	cp := append([]byte(nil), data...)
	c.cmdQMu.Lock()
	if c.cmdClosed {
		c.cmdQMu.Unlock()
		return
	}
	c.cmdQueue = append(c.cmdQueue, queuedCmd{typ: typ, data: cp})
	c.cmdQMu.Unlock()
	select {
	case c.cmdWake <- struct{}{}:
	default:
	}
}

// Close останавливает фоновые воркеры команд и ACK, дожидаясь их завершения.
func (c *Conn) Close() {
	c.closeOnce.Do(func() {
		c.cmdQMu.Lock()
		c.cmdClosed = true
		c.cmdQueue = nil
		c.cmdQMu.Unlock()
		c.workerOnce.Do(func() {
			close(c.cmdDone)
		})
		close(c.cmdStop)
		<-c.cmdDone

		c.ackOnce.Do(func() {
			close(c.ackDone)
		})
		close(c.ackStop)
		<-c.ackDone
	})
}

func (c *Conn) clearWSLocked(ws *websocket.Conn) {
	if c.ws == ws {
		c.ws = nil
	}
	if c.wsActive == ws {
		c.wsActive = nil
	}
}

func (c *Conn) clearWS(ws *websocket.Conn) {
	c.wsMu.Lock()
	c.clearWSLocked(ws)
	c.wsMu.Unlock()
}

// Emit атомарно записывает событие в журнал (назначая следующий seq) и, если соединение готово после HELLO/replay,
// немедленно отправляет его в том же порядке seq. Дисковый I/O журнала выполняется вне wsMu.
func (c *Conn) Emit(factory func(seq int64) any) {
	c.emitMu.Lock()
	defer c.emitMu.Unlock()
	raw := c.journal.Append(factory)
	if raw == nil {
		return
	}
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	if c.ws == nil {
		return
	}
	_ = c.writeLocked(c.ws, raw)
}

// Publish - событие уже записано в журнал, здесь только отправка при наличии связи.
func (c *Conn) Publish(raw []byte) {
	if raw != nil {
		c.send(raw)
	}
}

// SendTransient отправляет непоследовательное сообщение (HEARTBEAT, PONG, CMD_ACK), не блокируясь на дисковом I/O журнала.
func (c *Conn) SendTransient(v any) {
	if b, err := json.Marshal(v); err == nil {
		c.send(b)
	}
}

func (c *Conn) writeLocked(ws *websocket.Conn, raw []byte) error {
	_ = ws.SetWriteDeadline(time.Now().Add(15 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, raw); err != nil {
		debugf("Ошибка отправки: %v", err)
		c.clearWSLocked(ws)
		_ = ws.Close()
		return err
	}
	return nil
}

func (c *Conn) send(raw []byte) {
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	if c.wsActive == nil {
		return
	}
	_ = c.writeLocked(c.wsActive, raw)
}

func (c *Conn) sendJSON(v any) {
	c.SendTransient(v)
}

// Run крутит цикл подключения до отмены контекста.
func (c *Conn) Run(ctx context.Context) {
	defer c.Close()
	if strings.TrimSpace(c.cfg.ServerURL) == "" {
		logf("agent.server-url не задан - агент не может подключиться")
		<-ctx.Done()
		return
	}
	c.workerOnce.Do(c.startCommandWorker)
	c.ackOnce.Do(c.startAckWorker)
	logf("Агент %s стартовал, сервер %s", c.cfg.AgentID, c.cfg.ServerURL)
	for ctx.Err() == nil {
		c.session(ctx)
		if ctx.Err() != nil {
			return
		}
		d := c.backoff.Next()
		logf("Повторное подключение через %d мс", d.Milliseconds())
		select {
		case <-time.After(d):
		case <-ctx.Done():
			return
		}
	}
}

func (c *Conn) session(ctx context.Context) {
	token := c.cfg.CurrentToken()
	if token == "" {
		logf("Токен агента не задан")
		return
	}
	h := http.Header{}
	h.Set("Authorization", "Bearer "+token)
	h.Set("X-Agent-Id", c.cfg.AgentID)
	d := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	ws, _, err := d.DialContext(ctx, c.cfg.ServerURL, h)
	if err != nil {
		logf("Не удалось подключиться к серверу: %v", err)
		return
	}
	c.backoff.Reset()
	logf("Соединение с сервером установлено")
	defer func() {
		c.clearWS(ws)
		_ = ws.Close()
	}()

	readTimeout := 3 * c.cfg.HeartbeatInterval
	if readTimeout < 25*time.Second {
		readTimeout = 25 * time.Second
	}
	ws.SetPongHandler(func(string) error {
		_ = ws.SetReadDeadline(time.Now().Add(readTimeout))
		return nil
	})

	sessCtx, cancelSess := context.WithCancel(ctx)
	defer cancelSess()

	ackedSeq, err := c.sendHelloLocked(sessCtx, ws)
	if err != nil {
		logf("Ошибка отправки HELLO: %v", err)
		return
	}

	// Запускаем readLoop и heartbeat СРАЗУ после HELLO до начала потокового реплея журнала:
	// входящие ACK и PING читаются параллельно с реплеем (исключая TCP full-duplex дедлок на большом журнале).
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		for {
			_ = ws.SetReadDeadline(time.Now().Add(readTimeout))
			_, data, rerr := ws.ReadMessage()
			if rerr != nil {
				if ce, ok := rerr.(*websocket.CloseError); ok {
					logf("Сервер закрыл соединение: %d %s", ce.Code, ce.Text)
				} else if ctx.Err() == nil {
					logf("Ошибка соединения: %v", rerr)
				}
				c.clearWS(ws)
				_ = ws.Close()
				return
			}
			received := time.Now().UnixMilli()
			if c.onMessage(data, received) { // true - нужно переподключиться (например, после регистрации)
				c.clearWS(ws)
				_ = ws.Close()
				return
			}
		}
	}()

	stopHB := make(chan struct{})
	hbDone := make(chan struct{})
	defer func() {
		close(stopHB)
		cancelSess()
		c.clearWS(ws)
		_ = ws.Close()
		<-hbDone
		<-readDone
	}()

	go func() { // heartbeat + WebSocket Ping
		defer close(hbDone)
		t := time.NewTicker(c.cfg.HeartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				snap := c.metrics.Snapshot(c.k6Version(sessCtx), version, c.runs.ActiveRunIDs())
				if sessCtx.Err() != nil {
					return
				}
				hbBytes, merr := json.Marshal(snap)
				c.wsMu.Lock()
				if c.wsActive == ws {
					_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
					if merr == nil {
						_ = c.writeLocked(ws, hbBytes)
					}
				}
				c.wsMu.Unlock()
			case <-stopHB:
				return
			case <-readDone:
				return
			case <-sessCtx.Done():
				c.clearWS(ws)
				_ = ws.Close()
				return
			}
		}
	}()

	if err := c.streamReplayAndActivate(sessCtx, ws, ackedSeq, readDone); err != nil {
		if !errors.Is(err, errSessionClosed) && ctx.Err() == nil {
			logf("Ошибка потокового реплея журнала: %v", err)
		}
		return
	}

	select {
	case <-readDone:
	case <-ctx.Done():
	}
}

func (c *Conn) sendHelloLocked(ctx context.Context, ws *websocket.Conn) (int64, error) {
	// k6Version(ctx) вызываем вне emitMu, а срез seq/runs снимаем атомарно под emitMu
	k6Ver := c.k6Version(ctx)
	c.emitMu.Lock()
	defer c.emitMu.Unlock()
	var ackedSeq, lastSeq int64
	var journalID string
	if c.journal != nil {
		journalID = c.journal.ID()
		ackedSeq = c.journal.AckedSeq()
		lastSeq = c.journal.LastSeq()
	}
	helloBytes, err := json.Marshal(Hello{
		Type:            "HELLO",
		ProtocolVersion: protocolVersion,
		AgentVersion:    version,
		K6Version:       k6Ver,
		AgentTime:       time.Now().UnixMilli(),
		JournalID:       journalID,
		LastAckedSeq:    ackedSeq,
		LastSeq:         lastSeq,
		Runs:            c.runs.AgentRuns(),
	})
	if err != nil {
		return 0, err
	}
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	if err := c.writeLocked(ws, helloBytes); err != nil {
		return 0, err
	}
	c.wsActive = ws
	return ackedSeq, nil
}

// streamReplayAndActivate стримит неподтверждённые записи из журнала небольшими батчами (не загружая 256 МБ в память)
// и в финале под emitMu бесшовно переключает c.ws для живых Emit с сохранением строгого порядка seq.
func (c *Conn) streamReplayAndActivate(ctx context.Context, ws *websocket.Conn, ackedSeq int64, readDone <-chan struct{}) error {
	cursorSeq := ackedSeq
	var offset int64
	var gen uint64
	for {
		select {
		case <-readDone:
			return errSessionClosed
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		batch, nextSeq, nextOff, curGen := c.journal.ReadBatchAfter(cursorSeq, offset, gen, replayBatchItems, replayBatchBytes)
		offset, gen = nextOff, curGen
		if len(batch) == 0 {
			c.emitMu.Lock()
			tailErr := func() error {
				for {
					tail, tSeq, tOff, tGen := c.journal.ReadBatchAfter(cursorSeq, offset, gen, replayBatchItems, replayBatchBytes)
					offset, gen = tOff, tGen
					if len(tail) == 0 {
						c.wsMu.Lock()
						if c.wsActive != ws {
							c.wsMu.Unlock()
							return errSessionClosed
						}
						c.ws = ws
						c.wsMu.Unlock()
						return nil
					}
					for _, raw := range tail {
						c.wsMu.Lock()
						if c.wsActive != ws {
							c.wsMu.Unlock()
							return errSessionClosed
						}
						werr := c.writeLocked(ws, raw)
						c.wsMu.Unlock()
						if werr != nil {
							return werr
						}
					}
					cursorSeq = tSeq
				}
			}()
			c.emitMu.Unlock()
			return tailErr
		}

		for _, raw := range batch {
			select {
			case <-readDone:
				return errSessionClosed
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			c.wsMu.Lock()
			if c.wsActive != ws {
				c.wsMu.Unlock()
				return errSessionClosed
			}
			werr := c.writeLocked(ws, raw)
			c.wsMu.Unlock()
			if werr != nil {
				return werr
			}
		}
		cursorSeq = nextSeq
	}
}

// onMessage возвращает true, если соединение нужно закрыть.
func (c *Conn) onMessage(data []byte, receivedAt int64) bool {
	typ, err := decodeType(data)
	if err != nil {
		logf("Получено некорректное сообщение: %v", err)
		return false
	}
	switch typ {
	case "REGISTERED", "SERVER_TOKEN":
		var r Registered
		_ = json.Unmarshal(data, &r)
		if err := c.cfg.SavePermanent(r.PermanentToken); err != nil {
			logf("Не удалось сохранить постоянный токен, остаёмся на одноразовом для повтора: %v", err)
			return false
		}
		logf("Агент зарегистрирован на сервере, переподключаемся с постоянным токеном")
		// Переподключение доказывает серверу, что постоянный токен сохранён и работает; только после этого сервер гасит одноразовый.
		c.wsMu.Lock()
		if c.wsActive != nil {
			_ = c.wsActive.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "re-authenticate"),
				time.Now().Add(2*time.Second))
		}
		c.wsMu.Unlock()
		return true
	case "ACK":
		var a Ack
		_ = json.Unmarshal(data, &a)
		c.enqueueAck(a.UpToSeq)
	case "PING":
		var p Ping
		_ = json.Unmarshal(data, &p)
		c.SendTransient(Pong{Type: "PONG", PingID: p.PingID, T1: p.T1, T2: receivedAt, T3: time.Now().UnixMilli()})
	case "PREPARE", "CANCEL_PREPARE", "START", "STOP", "ABORT", "PAUSE", "RESUME", "SCALE_VUS", "LIVE_PLAN", "STOP_ALL", "CLEANUP", "CONTROL":
		// Отправляем в упорядоченную очередь одного воркера: readLoop никогда не блокируется на тяжёлых командах
		// (PING/PONG и ACK обрабатываются мгновенно), а PREPARE->CANCEL_PREPARE и START->STOP не обгоняют друг друга.
		c.enqueueCommand(typ, data)
	default:
		debugf("Игнорируем сообщение %s", typ)
	}
	return false
}

func (c *Conn) handleCommand(typ string, data []byte) {
	c.cmdMu.Lock()
	defer c.cmdMu.Unlock()
	var base struct {
		CmdID string `json:"cmdId"`
	}
	if err := json.Unmarshal(data, &base); err != nil {
		logf("Некорректный JSON команды %s: %v", typ, err)
		return
	}
	cmdID := strings.TrimSpace(base.CmdID)
	if cmdID != "" {
		c.recMu.Lock()
		if c.recSet[cmdID] {
			c.recMu.Unlock()
			c.SendTransient(ackOK(cmdID)) // повторная доставка уже успешно выполненной команды
			return
		}
		c.recMu.Unlock()
	}
	if typ == "CLEANUP" {
		c.flushPendingAck()
	}
	ack := c.runs.HandleCommand(typ, data)
	if ack.Ok && cmdID != "" {
		c.recMu.Lock()
		if !c.recSet[cmdID] {
			c.recSet[cmdID] = true
			c.recent = append(c.recent, cmdID)
			for len(c.recent) > 1000 {
				delete(c.recSet, c.recent[0])
				c.recent[0] = ""
				c.recent = c.recent[1:]
			}
		}
		c.recMu.Unlock()
	}
	c.SendTransient(ack)
}

var k6VersionRe = regexp.MustCompile(`(?:^|\S*[/\\])(?:x?k6\S*)\s+v?(\S+)`)

// k6Version - версия установленного k6, кэшируется по (ModTime, Size) бинарного файла c.cfg.K6Path,
// чтобы не форкать тяжёлый xk6 каждые 60 с во время нагрузочного теста.
func (c *Conn) k6Version(ctx context.Context) *string {
	if ctx == nil {
		ctx = context.Background()
	}
	c.k6mu.Lock()
	defer c.k6mu.Unlock()

	if ctx.Err() != nil {
		return c.k6ver
	}
	binPath := strings.TrimSpace(c.cfg.K6Path)
	if binPath == "" {
		c.k6haveStat = false
		c.k6ver = nil
		return nil
	}
	resolvedPath := binPath
	st, statErr := os.Stat(resolvedPath)
	if statErr != nil && !strings.ContainsAny(binPath, `/\`) {
		if lp, lerr := exec.LookPath(binPath); lerr == nil {
			resolvedPath = lp
			st, statErr = os.Stat(resolvedPath)
		}
	}
	if statErr != nil {
		if os.IsNotExist(statErr) {
			c.k6haveStat = false
			c.k6ver = nil
			return nil
		}
		if time.Since(c.k6checked) < 60*time.Second {
			return c.k6ver
		}
	} else if st.IsDir() {
		c.k6haveStat = false
		c.k6ver = nil
		return nil
	} else if c.k6haveStat && c.k6path == resolvedPath && c.k6size == st.Size() && c.k6modTime.Equal(st.ModTime()) {
		return c.k6ver
	} else if !c.k6haveStat && c.k6path == resolvedPath && time.Since(c.k6checked) < 10*time.Second {
		// защита от частого форка при битом/временно заблокированном бинаре
		return c.k6ver
	}

	execCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(execCtx, resolvedPath, "version").CombinedOutput()
	if err != nil && ctx.Err() != nil {
		return c.k6ver
	}
	c.k6checked = time.Now()
	if err != nil && len(out) == 0 {
		c.k6haveStat = false
		c.k6path = resolvedPath
		c.k6ver = nil
		return nil
	}
	c.k6ver = parseK6VersionOutput(string(out))
	if statErr == nil {
		c.k6haveStat = true
		c.k6path = resolvedPath
		c.k6size = st.Size()
		c.k6modTime = st.ModTime()
	}
	return c.k6ver
}

func parseK6VersionOutput(raw string) *string {
	line := strings.TrimSpace(strings.SplitN(raw, "\n", 2)[0])
	if line == "" {
		return nil
	}
	v := line
	if m := k6VersionRe.FindStringSubmatch(line); m != nil {
		v = m[1]
	}
	if strings.Contains(raw, "Extensions:") && !strings.HasSuffix(v, "-ext") {
		v += "-ext"
	}
	return &v
}
