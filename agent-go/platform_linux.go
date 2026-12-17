//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func isWindows() bool { return false }

func diskFree(path string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0
	}
	return int64(st.Bavail) * int64(st.Bsize)
}

func configureCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func interruptProcessGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		if err := syscall.Kill(-pid, syscall.SIGINT); err == nil || errors.Is(err, syscall.ESRCH) {
			return nil
		}
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil && !errors.Is(err, os.ErrProcessDone) && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

func killProcessGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	var pgErr error
	if pid > 0 {
		if err := syscall.Kill(-pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			pgErr = err
		}
	}
	if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) && !errors.Is(err, syscall.ESRCH) {
		if pgErr != nil {
			return pgErr
		}
		return err
	}
	return nil
}

func killVerifiedOrphanPid(pid int, runDir string) bool {
	if pid <= 1 || pid == os.Getpid() {
		return false
	}
	procDir := fmt.Sprintf("/proc/%d", pid)
	cmdline, err := os.ReadFile(filepath.Join(procDir, "cmdline"))
	if err != nil || !matchesOrphanK6Cmdline(cmdline, runDir) {
		return false
	}
	logf("Завершаем осиротевший процесс k6 (pid %d, каталог %s)", pid, runDir)
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = syscall.Kill(pid, syscall.SIGKILL)
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(procDir); os.IsNotExist(err) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	return true
}

func cleanupOrphanRunProcess(runDir string) {
	if runDir == "" {
		return
	}
	killedByPidFile := false
	if b, err := os.ReadFile(filepath.Join(runDir, "k6.pid")); err == nil {
		if pid, perr := strconv.Atoi(strings.TrimSpace(string(b))); perr == nil {
			killedByPidFile = killVerifiedOrphanPid(pid, runDir)
		}
	}
	if killedByPidFile {
		return
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid, perr := strconv.Atoi(e.Name())
		if perr != nil {
			continue
		}
		killVerifiedOrphanPid(pid, runDir)
	}
}
