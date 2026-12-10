package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExecRunTTYNaturalExitDeliversLargeOutput(t *testing.T) {
	payload := bytes.Repeat([]byte{'x'}, 2<<20)
	path := filepath.Join(t.TempDir(), "payload")
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/cat", path)
	if st := execRunWait(t, f, 10*time.Second); st.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if got := f.stdout.Bytes(); !bytes.Equal(got, payload) {
		t.Fatalf("delivered %d bytes, want %d", len(got), len(payload))
	}
}

func TestExecRunTTYNaturalExitLeavesIdleSlaveHolder(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", "sleep 30 & echo final; exit 0")
	if st := execRunWait(t, f, 3*time.Second); st.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if got := f.stdout.String(); got != "final\r\n" {
		t.Fatalf("stdout %q", got)
	}
}

func TestExecRunTTYNaturalExitDrainsWritingSlaveHolder(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", "yes & echo final; exit 0")
	if st := execRunWait(t, f, 3*time.Second); st.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if !strings.Contains(f.stdout.String(), "final") {
		t.Fatalf("stdout lost the payload's own output: %q", f.stdout.String())
	}
}


func TestExecRunTTYStdoutBackpressureDoesNotBlockCancellation(t *testing.T) {
	root := t.TempDir()
	payloadPath, ready := filepath.Join(root, "payload"), filepath.Join(root, "ready")
	// More output than the unread stdout pipe can hold, so the helper has to
	// stop accepting output while the host never reads it.
	if err := os.WriteFile(payloadPath, bytes.Repeat([]byte{'x'}, 200_000), 0o600); err != nil {
		t.Fatal(err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, "-test.run=^TestExecRunProcess$", "--", "--nonce", execTestNonce, "--tty", "80x24", "--",
		"/bin/sh", "-c", "cat "+payloadPath+"; echo ready > "+ready+"; while :; do sleep 1; done")
	cmd.Env = append(os.Environ(), "LANDO_TEST_EXEC_RUN=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	// The returned reader is deliberately never read: the host is stalled.
	if _, err = cmd.StdoutPipe(); err != nil {
		t.Fatal(err)
	}
	stderr := new(bytes.Buffer)
	cmd.Stderr = stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() {
		_ = stdin.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	})
	execTestWaitFile(t, ready)
	if _, err = stdin.Write(execEncodeFrame(execFrameSignal, []byte{execSignalTerminate})); err != nil {
		t.Fatalf("signal write: %v", err)
	}
	select {
	case err := <-done:
		done <- err
		code := cmd.ProcessState.ExitCode()
		if code != 143 {
			t.Fatalf("exit=%d stderr=%q", code, stderr.String())
		}
	case <-time.After(6 * time.Second):
		t.Fatal("a stalled host stream blocked cancellation")
	}
}
