package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunFallsBackToTheProcessGroupWithoutProc(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "proc")
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t74\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0o644); err != nil {
		t.Fatal(err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	// Keep the handler as the only orphan. A sleep subprocess killed by the
	// group signal could otherwise be reaped last and supply the exit status.
	manager := serviceScript(t, dir, "manager.sh", `
LANDO_TEST_SERVICE_CHILD_READY="$2" LANDO_TEST_SERVICE_CHILD="$3" "$1" -test.run=^TestServiceRunProcess$ &
wait`)
	fixture := serviceRunStart(
		t,
		[]string{"LANDO_TEST_SERVICE_PROC_ROOT=" + root},
		"--stop-signal", "15", "--stop-timeout", "2", "--", manager, binary, ready, marker,
	)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, marker, 3*time.Second)
	if state := serviceRunWait(t, fixture, 4*time.Second); state.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if got := strings.Count(fixture.stderr.String(), "cannot read /proc"); got != 1 {
		t.Fatalf("stderr=%q", fixture.stderr.String())
	}
}

func TestServiceRunExitsAtTheDeadlineWithAnUnreachableOrphan(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid unavailable")
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "proc")
	if err := os.MkdirAll(filepath.Join(root, "self"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t74\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0o644); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(dir, "pid")
	orphan := serviceScript(t, dir, "orphan.sh", `
trap '' TERM
echo $$ > `+pidFile+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(
		t,
		[]string{"LANDO_TEST_SERVICE_PROC_ROOT=" + root},
		"--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c",
		setsid+" "+orphan+" >/dev/null 2>&1 & trap '' TERM; while :; do sleep 0.02; done",
	)
	execTestWaitFile(t, pidFile)
	pid, err := strconv.Atoi(strings.TrimSpace(serviceRead(t, pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	at := serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 4*time.Second)
	if state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if elapsed := time.Since(at); elapsed > 2800*time.Millisecond {
		t.Fatalf("exit after %s, want the 2s budget", elapsed)
	}
	if got := strings.Count(fixture.stderr.String(), "cannot read /proc"); got != 1 {
		t.Fatalf("stderr=%q", fixture.stderr.String())
	}
}
