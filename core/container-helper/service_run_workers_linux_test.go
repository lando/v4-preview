package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunSparesDrainingChildrenWithoutAHandler(t *testing.T) {
	dir := t.TempDir()
	ready, done := filepath.Join(dir, "ready"), filepath.Join(dir, "done")
	// The child's default TERM disposition lets an early signal interrupt the drain.
	// Copy sleep so /proc sees a different executable from the parent even when
	// both commands are BusyBox applets.
	parent := serviceScript(t, dir, "parent.sh", `
cp /bin/sleep `+dir+`/sleep
`+dir+`/sleep 5.2 &
child=$!
trap 'wait "$child"; echo "child $?" > `+done+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "6", "--", parent)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 8*time.Second)
	if state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	// The child finished on its own; a descent signal would have made it 143.
	if got := serviceRead(t, done); got != "child 0\n" {
		t.Fatalf("the descent killed a draining child: %q", got)
	}
}

// descentSample is just after the 4.5s descent of a 6s budget. It proves the
// worker was not killed outright; a shell defers its trap to the running
// foreground command, so the record the worker leaves later is the real proof.
const descentSample = 4700 * time.Millisecond

// sparedWorkerFixture starts a manager that traps TERM and waits for a worker
// which catches TERM and finishes its own work after the descent. The worker is
// alive and catching when the descent runs, so only the production rule can save
// it from being signalled. With faultExe set, the worker's /proc exe link read
// fails, which is the unreadable-link fallback.
func sparedWorkerFixture(t *testing.T, faultExe bool) (*serviceRunFixture, string, string, string, string) {
	t.Helper()
	dir := t.TempDir()
	ready, done, records, pidFile, stopped := filepath.Join(dir, "ready"), filepath.Join(dir, "done"),
		filepath.Join(dir, "records"), filepath.Join(dir, "pid"), filepath.Join(dir, "stopped")
	// The worker's five seconds of work start at the stop, not at its launch, so a
	// slow start cannot make it finish before the descent.
	manager := serviceScript(t, dir, "manager.sh", fmt.Sprintf(`
sh -c 'echo $$ > %[4]s; trap "echo child TERM >> %[3]s" TERM; while [ ! -e %[5]s ]; do sleep 0.01; done; sleep 5; echo done > %[2]s' &
while [ ! -s %[4]s ]; do sleep 0.01; done
trap ': > %[5]s; wait; exit 0' TERM
echo ready > %[1]s
while :; do sleep 0.02; done`, ready, done, records, pidFile, stopped))
	env := []string{}
	if faultExe {
		env = append(env, "LANDO_TEST_SERVICE_EXE_FAULT_PID_FILE="+pidFile)
	}
	fixture := serviceRunStart(t, env, "--stop-signal", "15", "--stop-timeout", "6", "--", manager)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	return fixture, done, records, pidFile, stopped
}

// assertSparedWorker proves the worker was alive and unsignalled after the
// descent and then finished its work before the deadline.
func assertSparedWorker(t *testing.T, fixture *serviceRunFixture, done, records, pidFile, stopped string) {
	t.Helper()
	pid, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(descentSample)
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("the descent terminated a worker it should have spared: %v", err)
	}
	if state := serviceRunWait(t, fixture, 8*time.Second); state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	// A shell defers a trap to its foreground command, so a signalled worker can
	// still finish; the record it leaves afterwards is what proves the descent
	// sent it a signal.
	if _, err := os.Stat(records); err == nil {
		t.Fatalf("the descent signalled a worker it should have spared: %q", strings.TrimSpace(serviceRead(t, records)))
	}
	if got := serviceRead(t, done); got != "done\n" {
		t.Fatalf("the worker was interrupted instead of drained: %q", got)
	}
	info, err := os.Stat(done)
	if err != nil {
		t.Fatal(err)
	}
	stopInfo, err := os.Stat(stopped)
	if err != nil {
		t.Fatal(err)
	}
	// Both timestamps come from the same filesystem, with the same clock granularity.
	if elapsed := info.ModTime().Sub(stopInfo.ModTime()); elapsed < 4400*time.Millisecond {
		t.Fatalf("the worker finished %s after the stop, before the descent", elapsed)
	}
}

func TestServiceRunSparesPoolWorkersOfADrainingManager(t *testing.T) {
	// Same-executable worker copies under a parent that handles the signal: the
	// parent is the server, so its workers are its business.
	fixture, done, records, pidFile, stopped := sparedWorkerFixture(t, false)
	assertSparedWorker(t, fixture, done, records, pidFile, stopped)
}

func TestServiceRunSparesWorkersWhenExecutablesAreUnreadable(t *testing.T) {
	// With the child's /proc/<pid>/exe unreadable the helper cannot prove it is a
	// different program, so it falls back to sparing a child of a parent that
	// handles the stop signal.
	fixture, done, records, pidFile, stopped := sparedWorkerFixture(t, true)
	assertSparedWorker(t, fixture, done, records, pidFile, stopped)
}
