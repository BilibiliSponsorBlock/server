//go:build windows

package test

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func configureProcess(cmd *exec.Cmd) {
	// A private, hidden console permits a real Ctrl-Break even when go test is
	// launched by an IDE or CI service without an inherited console.
	const createNewConsole = 0x10
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNewConsole | syscall.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
}

func interruptProcess(cmd *exec.Cmd) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	helper := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWindowsConsoleSignalHelper$")
	helper.Env = append(os.Environ(), "BSB_TEST_SIGNAL_PID="+strconv.Itoa(cmd.Process.Pid))
	out, err := helper.CombinedOutput()
	if err != nil {
		return fmt.Errorf("Windows Ctrl-Break helper: %w: %s", err, out)
	}
	return nil
}

func TestWindowsConsoleSignalHelper(t *testing.T) {
	raw := os.Getenv("BSB_TEST_SIGNAL_PID")
	if raw == "" {
		t.Skip("invoked only by the server process shutdown helper")
	}
	pid, err := strconv.ParseUint(raw, 10, 32)
	if err != nil || pid == 0 {
		t.Fatal("invalid shutdown helper PID")
	}
	kernel := syscall.NewLazyDLL("kernel32.dll")
	kernel.NewProc("FreeConsole").Call()
	if ok, _, err := kernel.NewProc("AttachConsole").Call(uintptr(pid)); ok == 0 {
		t.Fatalf("attach to test server console: %v", err)
	}
	defer kernel.NewProc("FreeConsole").Call()
	const ctrlBreakEvent = 1
	if ok, _, err := kernel.NewProc("GenerateConsoleCtrlEvent").Call(ctrlBreakEvent, uintptr(pid)); ok == 0 {
		t.Fatalf("send test server Ctrl-Break: %v", err)
	}
}
