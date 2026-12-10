package main

import (
	"errors"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestExecRunTTYPayloadOwnsTheTerminal(t *testing.T) {
	for _, tc := range []struct {
		name        string
		attachStdin bool
	}{
		{"attached keyboard", true},
		{"unattached stdin", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pty := openExecPTY(t)
			pidFile := filepath.Join(t.TempDir(), "pid")
			run := pty.start(t, tc.attachStdin, "--nonce", execTestNonce, "--tty", "--",
				"/bin/sh", "-c", "echo $$ > "+pidFile+"; while :; do sleep 1; done")
			pid := execTestProcessID(t, execTestWaitFile(t, pidFile))
			stat := execTestProcStat(t, pid)
			if stat.pgrp != pid || stat.tpgid != pid {
				t.Fatalf("pgrp=%d tpgid=%d, want payload %d as foreground group", stat.pgrp, stat.tpgid, pid)
			}
			if stat.session != run.cmd.Process.Pid {
				t.Fatalf("session=%d, helper %d", stat.session, run.cmd.Process.Pid)
			}
			if err := syscall.Kill(run.cmd.Process.Pid, syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
			if code := run.wait(t, 6*time.Second); code != 128+int(syscall.SIGTERM) {
				t.Fatalf("exit=%d", code)
			}
			if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatalf("payload remains: %v", err)
			}
		})
	}
}

func TestExecRunTTYKeyboardInterruptReachesThePayload(t *testing.T) {
	pty := openExecPTY(t)
	root := t.TempDir()
	ready, received := filepath.Join(root, "ready"), filepath.Join(root, "received")
	run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "/bin/sh", "-c",
		"trap 'echo INT > "+received+"; exit 42' INT; echo ready > "+ready+"; while :; do sleep 0.05; done")
	execTestWaitFile(t, ready)
	if _, err := pty.master.Write([]byte{3}); err != nil {
		t.Fatal(err)
	}
	if code := run.wait(t, 6*time.Second); code != 42 {
		t.Fatalf("exit=%d, want the payload's own trap status", code)
	}
	if text := string(execTestWaitFile(t, received)); text != "INT\n" {
		t.Fatalf("payload received %q", text)
	}
}

func TestExecRunTTYJobControlKeepsTheForegroundGroup(t *testing.T) {
	pty := openExecPTY(t)
	root := t.TempDir()
	shellPID, childStat := filepath.Join(root, "shell"), filepath.Join(root, "child")
	run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "/bin/sh", "-c",
		"set -m; echo $$ > "+shellPID+"; /bin/sh -c 'cat /proc/self/stat > "+childStat+"'; echo done")
	if code := run.wait(t, 6*time.Second); code != 0 {
		t.Fatalf("exit=%d", code)
	}
	shell := execTestProcessID(t, execTestWaitFile(t, shellPID))
	job := execTestParseStat(t, string(execTestWaitFile(t, childStat)))
	if job.pgrp == shell {
		t.Fatalf("job control placed the job in the shell's group %d", shell)
	}
	if job.tpgid != job.pgrp {
		t.Fatalf("job pgrp=%d tpgid=%d", job.pgrp, job.tpgid)
	}
}

func TestExecRunTTYCancellationJoinsTheTree(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid is unavailable")
	}
	for _, tc := range []struct {
		name string
		sig  syscall.Signal
	}{
		{"int", syscall.SIGINT},
		{"term", syscall.SIGTERM},
		{"hup", syscall.SIGHUP},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pty := openExecPTY(t)
			root := t.TempDir()
			ready, escaped := filepath.Join(root, "ready"), filepath.Join(root, "escaped")
			script := setsid + " /bin/sh -c 'trap \"\" INT TERM HUP; echo $$ > " + escaped + "; while :; do sleep 1; done' & " +
				"trap ':' INT TERM HUP; echo $$ > " + ready + "; while :; do sleep 1; done"
			run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "/bin/sh", "-c", script)
			mainPID := execTestProcessID(t, execTestWaitFile(t, ready))
			escapee := execTestProcessID(t, execTestWaitFile(t, escaped))
			if err := syscall.Kill(run.cmd.Process.Pid, tc.sig); err != nil {
				t.Fatal(err)
			}
			if code := run.wait(t, 6*time.Second); code != 128+int(tc.sig) {
				t.Fatalf("exit=%d want %d", code, 128+int(tc.sig))
			}
			for _, pid := range []int{mainPID, escapee} {
				if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
					t.Fatalf("process %d remains: %v", pid, err)
				}
			}
		})
	}
}
