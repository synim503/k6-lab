package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var version = "go-dev" // задаётся при сборке: -ldflags "-X main.version=..."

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

	emitMu sync.Mutex // сериализует Emit и HELLO/replay для строгого порядка seq без удержания wsMu на дисковом I/O
	wsMu   sync.Mutex // узкая блокировка сокета ws (HEARTBEAT/PONG/CMD_ACK не ждут диска журнала)
	ws     *websocket.Conn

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

	k6mu      sync.Mutex
	k6ver     *string
	k6checked time.Time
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
	}
}

func (c *Conn) startCommandWorker() {
	go func() {
		defer close(c.cmdDone)
		for {
			c.cmdQMu.Lock()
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
			closed := c.cmdClosed
			c.cmdQMu.Unlock()
			if closed {
				return
			}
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

// Close останавливает фоновый обработчик команд и дожидается завершения текущих команд.
func (c *Conn) Close() {
	c.closeOnce.Do(func() {
		c.cmdQMu.Lock()
		c.cmdClosed = true
		c.cmdQMu.Unlock()
		c.workerOnce.Do(func() {
			close(c.cmdDone)
		})
		close(c.cmdStop)
		<-c.cmdDone
	})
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
		_ = ws.Close()
		if c.ws == ws {
			c.ws = nil
		}
		return err
	}
	return nil
}

func (c *Conn) send(raw []byte) {
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	if c.ws == nil {
		return
	}
	_ = c.writeLocked(c.ws, raw)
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
		c.wsMu.Lock()
		if c.ws == ws {
			c.ws = nil
		}
		c.wsMu.Unlock()
		_ = ws.Close()
	}()

	readTimeout := 3 * c.cfg.HeartbeatInterval
	if readTimeout < 90*time.Second {
		readTimeout = 90 * time.Second
	}
	ws.SetPongHandler(func(string) error {
		_ = ws.SetReadDeadline(time.Now().Add(readTimeout))
		return nil
	})

	// Отправляем HELLO и все неподтверждённые события ДО публикации c.ws и запуска heartbeat,
	// удерживая c.emitMu: параллельный Emit не вклинится между HELLO и replay и не нарушит порядок seq.
	if err := c.sendHelloAndReplayLocked(ws); err != nil {
		logf("Ошибка отправки HELLO/replay: %v", err)
		return
	}

	stop := make(chan struct{})
	defer close(stop)
	go func() { // heartbeat
		t := time.NewTicker(c.cfg.HeartbeatInterval)
		defer t.Stop()
		for {
			select {
			case <-t.C:
				c.SendTransient(c.metrics.Snapshot(c.k6Version(), version, c.runs.ActiveRunIDs()))
			case <-stop:
				return
			case <-ctx.Done():
				_ = ws.Close()
				return
			}
		}
	}()

	for {
		_ = ws.SetReadDeadline(time.Now().Add(readTimeout))
		_, data, err := ws.ReadMessage()
		if err != nil {
			if ce, ok := err.(*websocket.CloseError); ok {
				logf("Сервер закрыл соединение: %d %s", ce.Code, ce.Text)
			} else {
				logf("Ошибка соединения: %v", err)
			}
			return
		}
		received := time.Now().UnixMilli()
		if c.onMessage(data, received) { // true - нужно переподключиться (например, после регистрации)
			return
		}
	}
}

func (c *Conn) sendHelloAndReplayLocked(ws *websocket.Conn) error {
	// k6Version() может запускать подпроцесс — вызываем ДО блокировки emitMu, а seq/runs снимаем строго под emitMu
	k6Ver := c.k6Version()
	c.emitMu.Lock()
	defer c.emitMu.Unlock()
	ackedSeq := c.journal.AckedSeq()
	lastSeq := c.journal.LastSeq()
	unacked := c.journal.Unacked()
	helloBytes, err := json.Marshal(Hello{
		Type:            "HELLO",
		ProtocolVersion: protocolVersion,
		AgentVersion:    version,
		K6Version:       k6Ver,
		AgentTime:       time.Now().UnixMilli(),
		LastAckedSeq:    ackedSeq,
		LastSeq:         lastSeq,
		Runs:            c.runs.AgentRuns(),
	})
	if err != nil {
		return err
	}
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	if err := c.writeLocked(ws, helloBytes); err != nil {
		return err
	}
	for _, e := range unacked {
		if err := c.writeLocked(ws, e); err != nil {
			return err
		}
	}
	c.ws = ws
	return nil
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
		if c.ws != nil {
			_ = c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "re-authenticate"),
				time.Now().Add(2*time.Second))
		}
		c.wsMu.Unlock()
		return true
	case "ACK":
		var a Ack
		_ = json.Unmarshal(data, &a)
		c.journal.Ack(a.UpToSeq)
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

// k6Version - версия установленного k6 (кеш на 60 секунд); nil, если k6 не установлен.
// Если установлен бинарь с расширениями xk6 (вывод содержит "Extensions:"), добавляет суффикс "-ext".
func (c *Conn) k6Version() *string {
	c.k6mu.Lock()
	defer c.k6mu.Unlock()
	if time.Since(c.k6checked) < 60*time.Second {
		return c.k6ver
	}
	c.k6checked = time.Now()
	c.k6ver = nil
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, c.cfg.K6Path, "version").CombinedOutput()
	if err != nil && len(out) == 0 {
		return nil
	}
	c.k6ver = parseK6VersionOutput(string(out))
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
