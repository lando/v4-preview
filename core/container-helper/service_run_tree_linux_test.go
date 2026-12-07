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

func TestServiceRunSignalsAdoptedChildAfterShellDies(t *testing.T) {
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	child := serviceScript(t, dir, "child.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
sh `+child+` &
while [ ! -s `+ready+` ]; do sleep 0.01; done
while :; do sleep 0.02; done`)

	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", manager)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 5*time.Second)
	if state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if got := serviceRead(t, marker); got != "TERM\n" {
		t.Fatalf("marker=%q", got)
	}
}

func TestServiceRunSignalsAdoptedOrphanWhileDirectChildLives(t *testing.T) {
	dir := t.TempDir()
	ready, leafReady, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "leaf-ready"), filepath.Join(dir, "term")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+leafReady+`
while :; do sleep 0.02; done`)
	// The middle shell exits at once, so the leaf is reparented to the helper
	// while the direct child stays alive: no SIGCHLD announces the adoption.
	// The leaf starts, and installs its trap, before the parent ignores TERM.
	manager := serviceScript(t, dir, "manager.sh", `
sh -c 'sh `+leaf+` &'
while [ ! -s `+leafReady+` ]; do sleep 0.01; done
trap '' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)

	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "4", "--", manager)
	execTestWaitFile(t, ready)
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	seen := serviceWaitFile(t, marker, 1500*time.Millisecond)
	if delay := seen.Sub(at); delay > 1200*time.Millisecond {
		t.Fatalf("adopted orphan signalled after %s, before the descent at 3s", delay)
	}
	if state := serviceRunWait(t, fixture, 6*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunRescuesAHandlerChildBehindATrappingWrapper(t *testing.T) {
	dir := t.TempDir()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	leafReady, marker := filepath.Join(dir, "leaf-ready"), filepath.Join(dir, "term")
	// The child is a different executable than the shell wrapper and installs its
	// own handler. The wrapper's real trap cannot forward to a foreground child,
	// so the descent must rescue it.
	parent := serviceScript(t, dir, "parent.sh", `
trap 'echo stopping >&2; exit 0' TERM
LANDO_TEST_SERVICE_CHILD=`+marker+` LANDO_TEST_SERVICE_CHILD_READY=`+leafReady+` "$1" -test.run=^TestServiceRunProcess$`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "4", "--", "/bin/sh", parent, binary)
	execTestWaitFile(t, leafReady)
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	seen := serviceWaitFile(t, marker, 5*time.Second)
	if delay := seen.Sub(at); delay < 2900*time.Millisecond || delay > 3800*time.Millisecond {
		t.Fatalf("descent signal after %s, want about 3s (budget 4s) stderr=%q", delay, fixture.stderr.String())
	}
	state := serviceRunWait(t, fixture, 6*time.Second)
	if state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if got := serviceRead(t, marker); got != "stopped SIGTERM 0\n" {
		t.Fatalf("marker=%q", got)
	}
}

func TestServiceRunLeavesWorkersAloneBeforeTheDescent(t *testing.T) {
	dir := t.TempDir()
	ready := filepath.Join(dir, "ready")
	var workers, pendingReadiness []string
	for index := range 3 {
		workerReady := filepath.Join(dir, fmt.Sprintf("worker%d-ready", index))
		pendingReadiness = append(pendingReadiness, "[ ! -s "+workerReady+" ]")
		workers = append(workers, serviceScript(t, dir, fmt.Sprintf("worker%d.sh", index), `
trap 'echo TERM > `+filepath.Join(dir, fmt.Sprintf("worker%d", index))+`' TERM
echo ready > `+workerReady+`
while :; do sleep 0.02; done`))
	}
	parent := serviceScript(t, dir, "parent.sh", `
`+strings.Join(workers, " &\n")+` &
while `+strings.Join(pendingReadiness, " || ")+`; do sleep 0.01; done
trap '' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "4", "--", parent)
	execTestWaitFile(t, ready)
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	time.Sleep(1500 * time.Millisecond)
	for index := range 3 {
		if _, err := os.Stat(filepath.Join(dir, fmt.Sprintf("worker%d", index))); err == nil {
			t.Fatalf("worker %d signalled after %s, before the 3s descent", index, time.Since(at))
		}
	}
	serviceWaitFileWithStderr(t, fixture, filepath.Join(dir, "worker0"), 3*time.Second)
	if state := serviceRunWait(t, fixture, 6*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunDoesNotResignalAProcessThatStoppedHandling(t *testing.T) {
	dir := t.TempDir()
	ready, leafReady, records, pidFile := filepath.Join(dir, "ready"), filepath.Join(dir, "leaf-ready"),
		filepath.Join(dir, "records"), filepath.Join(dir, "pid")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo TERM >> `+records+`; trap - TERM' TERM
echo $$ > `+pidFile+`
echo ready > `+leafReady+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
sh -c 'sh `+leaf+` &'
while [ ! -s `+leafReady+` ]; do sleep 0.01; done
trap '' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "4", "--", manager)
	execTestWaitFile(t, ready)
	pid, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, records, 2*time.Second)
	// The adopted leaf handled its one signal and reset its disposition. The
	// descent must not signal it again, which would now kill it outright.
	time.Sleep(3300 * time.Millisecond)
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the descent re-signalled a process that no longer handles it: %v", err)
	}
	if got := strings.Count(serviceRead(t, records), "TERM"); got != 1 {
		t.Fatalf("deliveries=%d want 1", got)
	}
	if state := serviceRunWait(t, fixture, 4*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunNeverSignalsTheSameProcessTwice(t *testing.T) {
	dir := t.TempDir()
	ready, leafReady, records, pidFile := filepath.Join(dir, "ready"), filepath.Join(dir, "leaf-ready"),
		filepath.Join(dir, "records"), filepath.Join(dir, "pid")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo x >> `+records+`' TERM
echo $$ > `+pidFile+`
echo ready > `+leafReady+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
sh -c 'sh `+leaf+` &'
while [ ! -s `+leafReady+` ]; do sleep 0.01; done
trap '' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "4", "--", manager)
	execTestWaitFile(t, ready)
	pid, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, records, 2*time.Second)
	// The adopted process was signalled once on adoption; the descent at 3s
	// must skip it, so the count stays one through the deadline at 4s.
	if state := serviceRunWait(t, fixture, 6*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if got := strings.Count(serviceRead(t, records), "x"); got != 1 {
		t.Fatalf("deliveries=%d want 1", got)
	}
}

func TestServiceRunDeliveredOnceFollowsPidAndStartTime(t *testing.T) {
	dir := t.TempDir()
	records := filepath.Join(dir, "records")
	sentinelReady := filepath.Join(dir, "sentinel-ready")
	sentinel := exec.Command("/bin/sh", "-c", `trap 'echo x >> `+records+`' USR1; echo ready > `+sentinelReady+`; while :; do sleep 0.02; done`)
	if err := sentinel.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = sentinel.Process.Kill()
		_ = sentinel.Wait()
	})
	execTestWaitFile(t, sentinelReady)
	run := &serviceRun{delivered: map[serviceProcessKey]struct{}{}}
	pid := sentinel.Process.Pid
	run.signalOnce(pid, 100, syscall.SIGUSR1)
	serviceWaitFile(t, records, 2*time.Second)
	// Same pid and same start time is the same process: no second delivery.
	run.signalOnce(pid, 100, syscall.SIGUSR1)
	time.Sleep(200 * time.Millisecond)
	if got := strings.Count(serviceRead(t, records), "x"); got != 1 {
		t.Fatalf("deliveries=%d want 1 for one process identity", got)
	}
	// Same pid, different start time is a new process after reuse: delivered.
	run.signalOnce(pid, 101, syscall.SIGUSR1)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && strings.Count(serviceRead(t, records), "x") < 2 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := strings.Count(serviceRead(t, records), "x"); got != 2 {
		t.Fatalf("deliveries=%d want 2: a reused pid is a new process", got)
	}
}

func TestServiceRunReapsAdoptedOrphanWithoutEndingSupervision(t *testing.T) {
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c",
		`sh -c 'sleep 0.2' & sleep 0.6; exit 0`)
	started := time.Now()
	if state := serviceRunWait(t, fixture, 5*time.Second); state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if elapsed := time.Since(started); elapsed < 500*time.Millisecond {
		t.Fatalf("helper exited after %s: the adopted orphan's exit ended supervision", elapsed)
	}
}

func TestServiceRunDescendsToASetsidLeaf(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid unavailable")
	}
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	parent := serviceScript(t, dir, "parent.sh", `
`+setsid+` `+leaf+` &
while [ ! -s `+ready+` ]; do sleep 0.01; done
wait`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", parent)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, marker, 3*time.Second)
	if state := serviceRunWait(t, fixture, 4*time.Second); state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}
