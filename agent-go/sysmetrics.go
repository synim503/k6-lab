package main

import (
	"bytes"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Снимок ресурсов хоста из /proc (Linux). На других ОС недоступные значения равны 0.
type SystemMetrics struct {
	mu        sync.Mutex
	home      string
	prevTotal int64
	prevIdle  int64
	prevRx    int64
	prevTx    int64
	prevAt    time.Time
	havePrev  bool
}

func NewSystemMetrics(home string) *SystemMetrics {
	return &SystemMetrics{home: home, prevTotal: -1}
}

func (s *SystemMetrics) Snapshot(k6 *string, agentVersion string, active []string) Heartbeat {
	s.mu.Lock()
	defer s.mu.Unlock()
	used, total := memory()
	rx, tx := s.netRates()
	l1, l5, l15 := loadAvg()
	if active == nil {
		active = []string{}
	}
	return Heartbeat{
		Type: "HEARTBEAT", AgentTime: time.Now().UnixMilli(), CPUPct: s.cpuPct(), RAMUsedBytes: used, RAMTotalBytes: total,
		NetRxBytesPerSec: rx, NetTxBytesPerSec: tx, Load1: l1, Load5: l5, Load15: l15, DiskFreeBytes: diskFree(s.home),
		OpenSockets: sockets(), K6Version: k6, AgentVersion: agentVersion, ActiveRuns: active,
	}
}

// readFirstLine читает только первые <= 512 байт файла и возвращает первую строку без чтения десятков КБ и strings.Split.
func readFirstLine(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	var buf [512]byte
	n, _ := f.Read(buf[:])
	if n <= 0 {
		return ""
	}
	b := buf[:n]
	if i := bytes.IndexByte(b, '\n'); i >= 0 {
		b = b[:i]
	}
	return string(b)
}

func readSmallFile(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	var buf [2048]byte
	n, _ := f.Read(buf[:])
	if n <= 0 {
		return ""
	}
	return string(buf[:n])
}

func readLines(path string) []string {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return strings.Split(string(b), "\n")
}

func (s *SystemMetrics) cpuPct() float64 {
	first := readFirstLine("/proc/stat")
	if first == "" {
		return 0
	}
	p := strings.Fields(first)
	if len(p) < 5 {
		return 0
	}
	var total int64
	for i := 1; i < len(p); i++ {
		n, _ := strconv.ParseInt(p[i], 10, 64)
		total += n
	}
	idle, _ := strconv.ParseInt(p[4], 10, 64)
	if len(p) > 5 {
		iow, _ := strconv.ParseInt(p[5], 10, 64)
		idle += iow
	}
	pct := 0.0
	if s.prevTotal >= 0 && total > s.prevTotal {
		pct = 100.0 * (1.0 - float64(idle-s.prevIdle)/float64(total-s.prevTotal))
	}
	s.prevTotal, s.prevIdle = total, idle
	if pct < 0 {
		return 0
	}
	if pct > 100 {
		return 100
	}
	return pct
}

func memory() (used, total int64) {
	var avail int64
	for _, l := range readLines("/proc/meminfo") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		n, _ := strconv.ParseInt(f[1], 10, 64)
		switch f[0] {
		case "MemTotal:":
			total = n * 1024
		case "MemAvailable:":
			avail = n * 1024
		}
	}
	used = total - avail
	if used < 0 {
		used = 0
	}
	return
}

func (s *SystemMetrics) netRates() (int64, int64) {
	var rx, tx int64
	for _, l := range readLines("/proc/net/dev") {
		c := strings.Index(l, ":")
		if c < 0 {
			continue
		}
		if strings.TrimSpace(l[:c]) == "lo" {
			continue
		}
		p := strings.Fields(l[c+1:])
		if len(p) < 9 {
			continue
		}
		a, _ := strconv.ParseInt(p[0], 10, 64)
		b, _ := strconv.ParseInt(p[8], 10, 64)
		rx += a
		tx += b
	}
	now := time.Now()
	var orx, otx int64
	if s.havePrev && now.After(s.prevAt) {
		sec := now.Sub(s.prevAt).Seconds()
		orx = max64(0, int64(float64(rx-s.prevRx)/sec))
		otx = max64(0, int64(float64(tx-s.prevTx)/sec))
	}
	s.prevRx, s.prevTx, s.prevAt, s.havePrev = rx, tx, now, true
	return orx, otx
}

func loadAvg() (float64, float64, float64) {
	first := readFirstLine("/proc/loadavg")
	if first == "" {
		return 0, 0, 0
	}
	p := strings.Fields(first)
	if len(p) < 3 {
		return 0, 0, 0
	}
	a, _ := strconv.ParseFloat(p[0], 64)
	b, _ := strconv.ParseFloat(p[1], 64)
	c, _ := strconv.ParseFloat(p[2], 64)
	return a, b, c
}

func sockets() int {
	return parseSockstat(readSmallFile("/proc/net/sockstat"), readSmallFile("/proc/net/sockstat6"))
}

// parseSockstat суммирует активные сокеты (sockets: used) и TCP TIME_WAIT (tw) из /proc/net/sockstat и /proc/net/sockstat6.
func parseSockstat(sockstat, sockstat6 string) int {
	used := 0
	tw := 0
	for _, rawLine := range strings.Split(sockstat, "\n") {
		l := strings.TrimSpace(rawLine)
		switch {
		case strings.HasPrefix(l, "sockets:"):
			f := strings.Fields(l)
			for i := 1; i+1 < len(f); i += 2 {
				if f[i] == "used" {
					if n, err := strconv.Atoi(f[i+1]); err == nil && n > 0 {
						used += n
					}
				}
			}
		case strings.HasPrefix(l, "TCP:"):
			f := strings.Fields(l)
			for i := 1; i+1 < len(f); i += 2 {
				if f[i] == "tw" {
					if n, err := strconv.Atoi(f[i+1]); err == nil && n > 0 {
						tw += n
					}
				}
			}
		}
	}
	if sockstat6 != "" {
		for _, rawLine := range strings.Split(sockstat6, "\n") {
			l := strings.TrimSpace(rawLine)
			if strings.HasPrefix(l, "TCP6:") || strings.HasPrefix(l, "TCP:") {
				f := strings.Fields(l)
				for i := 1; i+1 < len(f); i += 2 {
					if f[i] == "tw" {
						if n, err := strconv.Atoi(f[i+1]); err == nil && n > 0 {
							tw += n
						}
					}
				}
			}
		}
	}
	return used + tw
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
