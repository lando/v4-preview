package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunKeepsStopQueuedUntilTheChildExists(t *testing.T) {
	dir := t.TempDir()
	ready, gate := filepath.Join(dir, "ready"), filepath.Join(dir, "gate")
	child := serviceScript(t, dir, "child.sh", `
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	started := filepath.Join(dir, "started")
	fixture := serviceRunStart(
		t,
		[]string{"LANDO_TEST_SERVICE_SCAN_WAIT=" + gate, "LANDO_TEST_SERVICE_STARTED=" + started},
		"--stop-signal", "15", "--stop-timeout", "2", "--", child,
	)
	serviceWaitFile(t, started, 2500*time.Millisecond)
	serviceWaitCaught(t, fixture.cmd.Process.Pid, syscall.SIGTERM)
	// The helper is still inside its pre-launch scan, so the child does not exist.
	serviceRunStop(t, fixture, syscall.SIGTERM)
	if _, err := os.Stat(ready); err == nil {
		t.Fatal("child started before the queued stop was delivered")
	}
	if err := os.WriteFile(gate, []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	released := time.Now()
	state := serviceRunWait(t, fixture, 5*time.Second)
	// 143 is the child dying on the queued TERM as soon as it existed; a lost
	// stop would instead wait out the two-second budget and exit 137.
	if state.ExitCode() != 128+int(syscall.SIGTERM) {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if elapsed := time.Since(released); elapsed > 800*time.Millisecond {
		t.Fatalf("helper took %s after the child was released", elapsed)
	}
	if _, err := os.Stat(ready); err == nil {
		t.Fatal("the stopped child ran before the queued signal landed")
	}
}

func TestServiceRunDeadlineKillsAtTheBudget(t *testing.T) {
	stubborn := `trap '' TERM; while :; do sleep 0.02; done`
	for _, tc := range []struct {
		timeout string
		budget  time.Duration
	}{
		{"2", 2 * time.Second},
		{"1", time.Second},
	} {
		t.Run("timeout-"+tc.timeout, func(t *testing.T) {
			fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", tc.timeout, "--", "/bin/sh", "-c", stubborn)
			time.Sleep(100 * time.Millisecond)
			at := serviceRunStop(t, fixture, syscall.SIGTERM)
			state := serviceRunWait(t, fixture, tc.budget+3*time.Second)
			if state.ExitCode() != 137 {
				t.Fatalf("exit=%d", state.ExitCode())
			}
			if elapsed := time.Since(at); elapsed < tc.budget-50*time.Millisecond || elapsed > tc.budget+900*time.Millisecond {
				t.Fatalf("killed after %s, want about %s", elapsed, tc.budget)
			}
		})
	}
}

func TestServiceRunKillsTheDirectChildAtTheDeadlineWhenTheScanOmitsIt(t *testing.T) {
	// Given a direct child that ignores the stop signal.
	child := exec.Command("/bin/sh", "-c", `trap '' TERM; while :; do sleep 0.02; done`)
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	pid := child.Process.Pid
	t.Cleanup(func() { _ = child.Process.Kill() })
	run := &serviceRun{
		direct:    pid,
		delivered: map[serviceProcessKey]struct{}{},
		cleaning:  true,
		stopAt:    time.Now(),
		// A scan that runs but lists no descendants, so only the helper's own
		// record of its direct child identifies the process to kill.
		probes: serviceRunProbes{
			scan: func() ([]execProcessRecord, error) { return nil, nil },
		},
	}

	// When the deadline passes.
	if _, done := run.step(time.Now()); done {
		t.Fatal("the helper exited before its post-kill grace")
	}
	code, done := run.step(time.Now().Add(serviceRunKillGrace))

	// Then it reports 137 and the direct child itself is gone.
	if !done || code != 137 {
		t.Fatalf("step=(%d,%v) want (137,true)", code, done)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var status syscall.WaitStatus
		waited, err := syscall.Wait4(pid, &status, syscall.WNOHANG, nil)
		if err == nil && waited == pid {
			if !status.Signaled() || status.Signal() != syscall.SIGKILL {
				t.Fatalf("direct child status=%v, want SIGKILL", status)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the direct child survived the deadline")
}

func TestServiceRunZeroTimeoutKillsImmediately(t *testing.T) {
	ready := filepath.Join(t.TempDir(), "ready")
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "0", "--", "/bin/sh", "-c",
		`trap '' TERM; echo ready > "$1"; while :; do sleep 0.02; done`, "child", ready)
	execTestWaitFile(t, ready)
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 3*time.Second)
	if state.ExitCode() != 137 {
		t.Fatalf("exit=%d", state.ExitCode())
	}
	if elapsed := time.Since(at); elapsed > 500*time.Millisecond {
		t.Fatalf("exit after %s, want immediate", elapsed)
	}
}

func TestServiceRunIdlesWithoutPolling(t *testing.T) {
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c", "sleep 60")
	time.Sleep(300 * time.Millisecond)
	before := serviceContextSwitches(t, fixture.cmd.Process.Pid)
	time.Sleep(time.Second)
	after := serviceContextSwitches(t, fixture.cmd.Process.Pid)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceRunWait(t, fixture, 5*time.Second)
	// A 10 ms poll loop would switch about 100 times per second; a supervisor
	// blocked on signals switches only for the signals it receives.
	if switches := after - before; switches > 25 {
		t.Fatalf("supervisor made %d context switches in one idle second", switches)
	}
}

func serviceContextSwitches(t *testing.T, pid int) int {
	t.Helper()
	content, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for _, line := range strings.Split(string(content), "\n") {
		name, value, ok := strings.Cut(line, ":")
		if !ok || (name != "voluntary_ctxt_switches" && name != "nonvoluntary_ctxt_switches") {
			continue
		}
		parsed, parseErr := strconv.Atoi(strings.TrimSpace(value))
		if parseErr != nil {
			t.Fatal(parseErr)
		}
		total += parsed
	}
	return total
}

func serviceWaitCaught(t *testing.T, pid int, sig syscall.Signal) {
	t.Helper()
	path := fmt.Sprintf("/proc/%d/status", pid)

	bit := uint64(1) << (uint(sig) - 1)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		content, err := os.ReadFile(path)
		if err == nil {
			for _, line := range strings.Split(string(content), "\n") {
				if !strings.HasPrefix(line, "SigCgt:") {
					continue
				}
				mask, parseErr := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(line, "SigCgt:")), 16, 64)
				if parseErr == nil && mask&bit != 0 {
					return
				}
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("process %d never caught signal %d", pid, sig)
}
