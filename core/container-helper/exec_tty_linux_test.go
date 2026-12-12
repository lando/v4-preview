package main

import (
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestExecRunTTYPayloadOwnsTheTerminal(t *testing.T) {
	root := t.TempDir()
	pidFile, ttyFile := filepath.Join(root, "pid"), filepath.Join(root, "tty")
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c",
		"test -t 0 && test -t 1 && test -t 2 && echo tty > "+ttyFile+"; echo $$ > "+pidFile+"; exec sleep 30")
	pid := execTestProcessID(t, execTestWaitFile(t, pidFile))
	execTestWaitFile(t, ttyFile)
	stat := execTestProcStat(t, pid)
	if stat.session != pid || stat.pgrp != pid || stat.tpgid != pid || stat.ttyNr == 0 {
		t.Fatalf("stat=%+v, want payload %d as session leader, foreground group, on a terminal", stat, pid)
	}
	execRunWrite(t, f, execEncodeFrame(execFrameSignal, []byte{execSignalTerminate}))
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 143 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("payload remains: %v", err)
	}
}

func TestExecRunTTYKeyboardInterruptReachesThePayload(t *testing.T) {
	t.Run("payload status", func(t *testing.T) {
		f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", "exec sleep 30")
		execRunWrite(t, f, execEncodeFrame(execFrameData, []byte{3}))
		if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 130 {
			t.Fatalf("exit=%d, want the payload's SIGINT status", st.ExitCode())
		}
	})
	t.Run("payload trap", func(t *testing.T) {
		root := t.TempDir()
		ready, received := filepath.Join(root, "ready"), filepath.Join(root, "received")
		f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c",
			"trap 'echo INT > "+received+"; exit 42' INT; echo ready > "+ready+"; while :; do sleep 0.05; done")
		execTestWaitFile(t, ready)
		execRunWrite(t, f, execEncodeFrame(execFrameData, []byte{3}))
		if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 42 {
			t.Fatalf("exit=%d, want the payload's own trap status", st.ExitCode())
		}
		if text := string(execTestWaitFile(t, received)); text != "INT\n" {
			t.Fatalf("payload received %q", text)
		}
	})
}

func TestExecRunTTYKeyboardEOFDeliversEOFToThePayload(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/cat")
	// The first ^D delivers the pending line to cat, the second is EOF.
	execRunWrite(t, f, execEncodeFrame(execFrameData, []byte("hello\x04\x04")))
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if count := strings.Count(f.stdout.String(), "hello"); count != 2 {
		t.Fatalf("stdout %q, want the echo and cat's copy", f.stdout.String())
	}
}

func TestExecRunTTYResizeReachesTheTerminal(t *testing.T) {
	root := t.TempDir()
	initial, resized, ready := filepath.Join(root, "initial"), filepath.Join(root, "resized"), filepath.Join(root, "ready")
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c",
		"stty size > "+initial+"; trap 'stty size > "+resized+"' WINCH; echo ready > "+ready+"; while :; do sleep 0.05; done")
	execTestWaitFile(t, ready)
	execTestWaitContent(t, initial, "24 80\n")
	// Detaching the keyboard leaves the terminal open for resizes.
	execRunWrite(t, f, execEncodeFrame(execFrameEOF, nil), execEncodeFrame(execFrameResize, []byte{0, 120, 0, 40}))
	execTestWaitContent(t, resized, "40 120\n")
	execRunWrite(t, f, execEncodeFrame(execFrameResize, []byte{0, 31, 0, 101}))
	execTestWaitContent(t, resized, "101 31\n")
	execRunWrite(t, f, execEncodeFrame(execFrameSignal, []byte{execSignalTerminate}))
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 143 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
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
			root := t.TempDir()
			ready, escaped := filepath.Join(root, "ready"), filepath.Join(root, "escaped")
			script := setsid + " /bin/sh -c 'trap \"\" INT TERM HUP; echo $$ > " + escaped + "; while :; do sleep 1; done' & " +
				"trap ':' INT TERM HUP; echo $$ > " + ready + "; while :; do sleep 1; done"
			f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", script)
			mainPID := execTestProcessID(t, execTestWaitFile(t, ready))
			escapee := execTestProcessID(t, execTestWaitFile(t, escaped))
			if err := syscall.Kill(f.cmd.Process.Pid, tc.sig); err != nil {
				t.Fatal(err)
			}
			if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 128+int(tc.sig) {
				t.Fatalf("exit=%d want %d stderr=%q", st.ExitCode(), 128+int(tc.sig), f.stderr.String())
			}
			for _, pid := range []int{mainPID, escapee} {
				if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
					t.Fatalf("process %d remains: %v", pid, err)
				}
			}
		})
	}
}

func TestExecRunTTYRawControlEOFHangsUp(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid is unavailable")
	}
	root := t.TempDir()
	ready, escaped := filepath.Join(root, "ready"), filepath.Join(root, "escaped")
	script := setsid + " /bin/sh -c 'trap \"\" HUP TERM INT; echo $$ > " + escaped + "; while :; do sleep 1; done' & " +
		"trap ':' HUP TERM INT; echo $$ > " + ready + "; while :; do sleep 1; done"
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", script)
	mainPID := execTestProcessID(t, execTestWaitFile(t, ready))
	escapee := execTestProcessID(t, execTestWaitFile(t, escaped))
	if err := f.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 129 {
		t.Fatalf("exit=%d, want a terminal hangup", st.ExitCode())
	}
	for _, pid := range []int{mainPID, escapee} {
		if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
			t.Fatalf("process %d remains: %v", pid, err)
		}
	}
}

func TestExecRunTTYJobControl(t *testing.T) {
	t.Run("job table", func(t *testing.T) {
		root := t.TempDir()
		jobs, killed := filepath.Join(root, "jobs"), filepath.Join(root, "killed")
		f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c",
			"set -m; sleep 100 & jobs > "+jobs+"; if kill %1; then echo killed > "+killed+"; fi")
		if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 0 {
			t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
		}
		if text := strings.TrimSpace(string(execTestWaitFile(t, jobs))); text == "" {
			t.Fatal("the shell listed no jobs")
		}
		execTestWaitFile(t, killed)
	})
	t.Run("suspend and resume", func(t *testing.T) {
		root := t.TempDir()
		ready, resumed := filepath.Join(root, "ready"), filepath.Join(root, "resumed")
		f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c",
			"set -m; echo ready > "+ready+"; sleep 100; if bg %1; then echo resumed > "+resumed+"; fi; kill %1")
		execTestWaitFile(t, ready)
		execRunWrite(t, f, execEncodeFrame(execFrameData, []byte{0x1a}))
		execTestWaitFile(t, resumed)
		if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 0 {
			t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
		}
	})
}

func TestExecRunTTYProtocolErrorCancels(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", "while :; do sleep 1; done")
	execRunWrite(t, f, []byte{9, 0, 0, 0, 0})
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 143 {
		t.Fatalf("exit=%d, want a protocol-error cancel", st.ExitCode())
	}
}
