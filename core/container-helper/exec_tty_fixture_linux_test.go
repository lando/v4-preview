package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// execPTY is a real pty pair. The test drives the master; the helper inherits
// the unlocked slave as its terminal, the way the engine hands it one.
type execPTY struct {
	master *os.File
	slave  *os.File
}

func openExecPTY(t *testing.T) *execPTY {
	t.Helper()
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			t.Skip("/dev/ptmx is unavailable")
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { master.Close() })
	var unlock int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		t.Fatalf("unlock pty: %v", errno)
	}
	var index uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&index))); errno != 0 {
		t.Fatalf("pty index: %v", errno)
	}
	slave, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", index), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatal(err)
	}
	return &execPTY{master: master, slave: slave}
}

// run starts cmd as a session leader whose controlling terminal is the slave.
// The test's own copy of the slave is closed, so the helper's descriptors are
// the only ones holding the terminal open.
func (p *execPTY) run(t *testing.T, attachStdin bool, cmd *exec.Cmd) *execTTYRun {
	t.Helper()
	ctty := 1
	if attachStdin {
		cmd.Stdin = p.slave
		ctty = 0
	}
	cmd.Stdout, cmd.Stderr = p.slave, p.slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: ctty}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if err := p.slave.Close(); err != nil {
		t.Fatal(err)
	}
	run := &execTTYRun{cmd: cmd, master: p.master, done: make(chan error, 1)}
	go func() { run.done <- cmd.Wait() }()
	t.Cleanup(func() { run.stop(t) })
	return run
}

// start runs the test binary's exec-run entry under the pty.
func (p *execPTY) start(t *testing.T, attachStdin bool, helperArgs ...string) *execTTYRun {
	t.Helper()
	if _, err := execDescendants(); err != nil {
		t.Skip("kernel does not expose process children: ", err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, append([]string{"-test.run=^TestExecRunProcess$", "--"}, helperArgs...)...)
	cmd.Env = append(os.Environ(), "LANDO_TEST_EXEC_RUN=1")
	return p.run(t, attachStdin, cmd)
}

type execTTYRun struct {
	cmd    *exec.Cmd
	master *os.File
	done   chan error
}

func (run *execTTYRun) wait(t *testing.T, timeout time.Duration) int {
	t.Helper()
	select {
	case err := <-run.done:
		run.done <- err
		if err != nil {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				t.Fatalf("wait: %v", err)
			}
		}
		return run.cmd.ProcessState.ExitCode()
	case <-time.After(timeout):
		t.Fatal("exec-run did not exit")
	}
	return 0
}

// drain reads what the payload wrote to its terminal. End of file arrives once
// the helper and its payload released the slave.
func (run *execTTYRun) drain(t *testing.T) string {
	t.Helper()
	text := make(chan string, 1)
	go func() {
		var out bytes.Buffer
		buf := make([]byte, 4096)
		for {
			n, err := run.master.Read(buf)
			out.Write(buf[:n])
			if err != nil {
				text <- out.String()
				return
			}
		}
	}()
	select {
	case output := <-text:
		return output
	case <-time.After(3 * time.Second):
		t.Fatal("terminal output never reached end of file")
	}
	return ""
}

func (run *execTTYRun) stop(t *testing.T) {
	t.Helper()
	select {
	case err := <-run.done:
		run.done <- err
	case <-time.After(5 * time.Second):
		if err := run.cmd.Process.Kill(); err != nil {
			t.Error(err)
		}
		<-run.done
	}
}

type execTestStat struct {
	pgrp, session, tpgid int
}

func execTestParseStat(t *testing.T, data string) execTestStat {
	t.Helper()
	right := strings.LastIndexByte(data, ')')
	if right < 0 {
		t.Fatalf("invalid stat: %q", data)
	}
	fields := strings.Fields(data[right+1:])
	if len(fields) < 6 {
		t.Fatalf("invalid stat: %q", data)
	}
	number := func(index int) int {
		value, err := strconv.Atoi(fields[index])
		if err != nil {
			t.Fatalf("invalid stat field %d in %q", index, data)
		}
		return value
	}
	return execTestStat{pgrp: number(2), session: number(3), tpgid: number(5)}
}

func execTestProcStat(t *testing.T, pid int) execTestStat {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		t.Fatal(err)
	}
	return execTestParseStat(t, string(data))
}

func execTestProcessID(t *testing.T, text []byte) int {
	t.Helper()
	pid, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil {
		t.Fatalf("invalid pid %q", text)
	}
	return pid
}
