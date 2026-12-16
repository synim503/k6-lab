package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// LivePlanServer - локальный HTTP-сервер на loopback для «живого» обновления весов операций внутри запущенного процесса k6.
// Обёртка __admin/k6lab-live.js периодически опрашивает GET /plan?v=<ver>: пока версия не менялась, сервер отвечает 204
// без тела; после команды LIVE_PLAN от админки отдаёт 200 с новым JSON-планом операций.
type LivePlanServer struct {
	URL string

	srv *http.Server
	ln  net.Listener

	mu   sync.RWMutex
	ver  int64
	body []byte
}

func StartLivePlanServer(initialPlanJSON string) (*LivePlanServer, error) {
	plan := strings.TrimSpace(initialPlanJSON)
	if plan == "" || !json.Valid([]byte(plan)) {
		plan = "[]"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("live plan listen: %w", err)
	}
	s := &LivePlanServer{
		URL: "http://" + ln.Addr().String() + "/plan",
		ln:  ln,
		ver: 1,
	}
	s.body = buildLivePlanBody(1, plan)

	mux := http.NewServeMux()
	mux.HandleFunc("/plan", s.handlePlan)
	s.srv = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		_ = s.srv.Serve(ln)
	}()
	return s, nil
}

func buildLivePlanBody(ver int64, planJSON string) []byte {
	return []byte(fmt.Sprintf(`{"v":%d,"ops":%s}`, ver, planJSON))
}

func (s *LivePlanServer) Update(planJSON string) error {
	plan := strings.TrimSpace(planJSON)
	if plan == "" || !json.Valid([]byte(plan)) {
		return fmt.Errorf("некорректный JSON плана операций")
	}
	s.mu.Lock()
	s.ver++
	s.body = buildLivePlanBody(s.ver, plan)
	s.mu.Unlock()
	return nil
}

func (s *LivePlanServer) handlePlan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	clientVer, _ := strconv.ParseInt(r.URL.Query().Get("v"), 10, 64)
	s.mu.RLock()
	ver := s.ver
	body := s.body
	s.mu.RUnlock()

	if clientVer == ver {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func (s *LivePlanServer) Close() {
	if s == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.srv.Shutdown(ctx)
	_ = s.ln.Close()
}

// extractInitialLivePlan достаёт K6LAB_LIVE_PLAN из JSON-конфига k6 (scenarios.k6lab_live.env.K6LAB_LIVE_PLAN).
func extractInitialLivePlan(k6Config json.RawMessage) string {
	if len(k6Config) == 0 {
		return "[]"
	}
	var root struct {
		Scenarios map[string]struct {
			Env map[string]string `json:"env"`
		} `json:"scenarios"`
	}
	if err := json.Unmarshal(k6Config, &root); err != nil {
		return "[]"
	}
	if sc, ok := root.Scenarios["k6lab_live"]; ok {
		if p := strings.TrimSpace(sc.Env["K6LAB_LIVE_PLAN"]); p != "" && json.Valid([]byte(p)) {
			return p
		}
	}
	return "[]"
}
