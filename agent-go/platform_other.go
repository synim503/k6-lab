//go:build !linux

package main

import (
	"errors"
	"os"
	"os/exec"
	"runtime"
)

func isWindows() bool { return runtime.GOOS == "windows" }

func diskFree(path string) int64 { return 0 }

func configureCmd(cmd *exec.Cmd) {}

func interruptProcessGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if isWindows() {
		return killProcessGroup(cmd)
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return err
	}
	return nil
}

func killProcessGroup(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return err
	}
	return nil
}

func cleanupOrphanRunProcess(runDir string) {}
