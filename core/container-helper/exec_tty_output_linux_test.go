package main

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// execTTYPipes is a terminal-mode exec-run the test drives frame by frame: the
// framed control channel on stdin and the terminal's output on stdout.
type execTTYPipes struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser
	stderr *execTestBuffer
}

func execTestTTYPipes(t *testing.T, argv ...string) *execTTYPipes {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	args := append([]string{"-test.run=^TestExecRunProcess$", "--", "--nonce", execTestNonce, "--tty", "80x24", "--"}, argv...)
	cmd := exec.Command(binary, args...)
	cmd.Env = append(os.Environ(), "LANDO_TEST_EXEC_RUN=1")
	pipes := &execTTYPipes{cmd: cmd, stderr: new(execTestBuffer)}
	cmd.Stderr = pipes.stderr
	if pipes.stdin, err = cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	if pipes.stdout, err = cmd.StdoutPipe(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = pipes.stdin.Close()
		_ = pipes.cmd.Process.Kill()
	})
	return pipes
}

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

// TestExecRunTTYSlowHostReceivesTheWholeTail proves the payload's own output is
// delivered even when the host reads slower than the helper buffers: up to
// execOutputMax of it is still queued when the payload exits, and the drain
// must not abandon that tail on a deadline.
func TestExecRunTTYSlowHostReceivesTheWholeTail(t *testing.T) {
	payload := bytes.Repeat([]byte{'x'}, 4<<20)
	path := filepath.Join(t.TempDir(), "payload")
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	pipes := execTestTTYPipes(t, "/bin/cat", path)
	if err := pipes.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var got []byte
	buf := make([]byte, 16*1024)
	for {
		n, err := pipes.stdout.Read(buf)
		got = append(got, buf[:n]...)
		if err != nil {
			break
		}
		// The slow consumer keeps the output queue under backpressure, so the
		// tail is still queued when the payload exits.
		time.Sleep(5 * time.Millisecond)
	}
	if err := pipes.cmd.Wait(); err != nil {
		t.Fatalf("wait: %v stderr=%q", err, pipes.stderr.String())
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("delivered %d bytes, want %d", len(got), len(payload))
	}
}

// TestExecRunTTYHostDisconnectDuringTailFlush proves a host that disappears
// during the full tail flush only ends the drain: the payload's status is
// final, and the helper exits at once instead of flushing the rest.
func TestExecRunTTYHostDisconnectDuringTailFlush(t *testing.T) {
	root := t.TempDir()
	payloadPath, pidPath := filepath.Join(root, "payload"), filepath.Join(root, "pid")
	if err := os.WriteFile(payloadPath, bytes.Repeat([]byte{'x'}, 2<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	pipes := execTestTTYPipes(t, "/bin/sh", "-c", "echo $$ > "+pidPath+"; cat "+payloadPath)
	if err := pipes.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	// Read slowly while the payload runs, then far slower: a flush that ignored
	// the hangup would need seconds to deliver the tail it still owes.
	slow := make(chan struct{})
	readDone := make(chan int, 1)
	go func() {
		buf := make([]byte, 8*1024)
		total := 0
		for {
			n, err := pipes.stdout.Read(buf)
			total += n
			if err != nil {
				readDone <- total
				return
			}
			pace := 2 * time.Millisecond
			select {
			case <-slow:
				pace = 30 * time.Millisecond
			default:
			}
			time.Sleep(pace)
		}
	}()
	// The shell is the payload: it leaves procfs only once the helper reaped it, so
	// the disconnect below always lands after the status became final.
	execTestWaitGone(t, execTestProcessID(t, execTestWaitFile(t, pidPath)))
	closed := time.Now()
	if err := pipes.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	close(slow)
	select {
	case <-readDone:
	case <-time.After(3 * time.Second):
		_ = pipes.cmd.Process.Kill()
		t.Fatalf("helper kept flushing %v after the host disconnected", time.Since(closed))
	}
	if err := pipes.cmd.Wait(); err != nil || pipes.cmd.ProcessState.ExitCode() != 0 {
		t.Fatalf("exit=%v stderr=%q, want the payload's own status", pipes.cmd.ProcessState, pipes.stderr.String())
	}
	if elapsed := time.Since(closed); elapsed > 2*time.Second {
		t.Fatalf("helper took %v to end the drain", elapsed)
	}
}

// TestExecRunTTYLateSignalKeepsThePayloadStatus proves a cancellation request
// that arrives after the payload was reaped only ends the tail flush: the
// command keeps the status it actually exited with.
func TestExecRunTTYLateSignalKeepsThePayloadStatus(t *testing.T) {
	root := t.TempDir()
	payloadPath, pidPath := filepath.Join(root, "payload"), filepath.Join(root, "pid")
	if err := os.WriteFile(payloadPath, bytes.Repeat([]byte{'x'}, 4<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	// The shell execs cat, so the recorded pid is the payload's and disappears
	// from procfs only once the helper reaped it.
	pipes := execTestTTYPipes(t, "/bin/sh", "-c", "echo $$ > "+pidPath+"; exec cat "+payloadPath)
	if err := pipes.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	slow := make(chan struct{})
	readDone := make(chan int, 1)
	go func() {
		buf := make([]byte, 16*1024)
		total := 0
		for {
			n, err := pipes.stdout.Read(buf)
			total += n
			if err != nil {
				readDone <- total
				return
			}
			pace := 5 * time.Millisecond
			select {
			case <-slow:
				pace = 50 * time.Millisecond
			default:
			}
			time.Sleep(pace)
		}
	}()
	payloadPID := execTestProcessID(t, execTestWaitFile(t, pidPath))
	execTestWaitGone(t, payloadPID)
	if _, err := pipes.stdin.Write(execEncodeFrame(execFrameSignal, []byte{execSignalInterrupt})); err != nil {
		t.Fatalf("signal write: %v", err)
	}
	sent := time.Now()
	close(slow)
	select {
	case <-readDone:
	case <-time.After(3 * time.Second):
		_ = pipes.cmd.Process.Kill()
		t.Fatalf("helper kept flushing %v after a late cancellation", time.Since(sent))
	}
	if err := pipes.cmd.Wait(); err != nil || pipes.cmd.ProcessState.ExitCode() != 0 {
		t.Fatalf("exit=%v stderr=%q, want the payload's own status", pipes.cmd.ProcessState, pipes.stderr.String())
	}
	if elapsed := time.Since(sent); elapsed > 2*time.Second {
		t.Fatalf("helper took %v to end the drain", elapsed)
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
	pipes := execTestTTYPipes(t, "/bin/sh", "-c", "cat "+payloadPath+"; echo ready > "+ready+"; while :; do sleep 1; done")
	if err := pipes.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	// The reader is deliberately never read: the host is stalled.
	done := make(chan error, 1)
	go func() { done <- pipes.cmd.Wait() }()
	t.Cleanup(func() {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = pipes.cmd.Process.Kill()
			<-done
		}
	})
	execTestWaitFile(t, ready)
	if _, err := pipes.stdin.Write(execEncodeFrame(execFrameSignal, []byte{execSignalTerminate})); err != nil {
		t.Fatalf("signal write: %v", err)
	}
	select {
	case err := <-done:
		done <- err
		if code := pipes.cmd.ProcessState.ExitCode(); code != 143 {
			t.Fatalf("exit=%d stderr=%q", code, pipes.stderr.String())
		}
	case <-time.After(6 * time.Second):
		t.Fatal("a stalled host stream blocked cancellation")
	}
}
