package main

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunReportsLastExitWhenManagerForwards(t *testing.T) {
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	server := serviceScript(t, dir, "server.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
sh `+server+` &
child=$!
trap 'kill -TERM "$child" 2>/dev/null; exit 0' TERM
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

func TestServiceRunReportsManagerExitAfterServerReaped(t *testing.T) {
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	server := serviceScript(t, dir, "server.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	manager := serviceScript(t, dir, "manager.sh", `
sh `+server+` &
child=$!
trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 23' TERM
while [ ! -s `+ready+` ]; do sleep 0.01; done
while :; do sleep 0.02; done`)

	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", manager)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	state := serviceRunWait(t, fixture, 5*time.Second)
	if state.ExitCode() != 23 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunNaturalExitStatuses(t *testing.T) {
	for _, tc := range []struct {
		name string
		argv []string
		code int
	}{
		{"exit", []string{"/bin/sh", "-c", "exit 7"}, 7},
		{"signal", []string{"/bin/sh", "-c", "kill -TERM $$"}, 143},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := serviceRunStart(t, nil, append([]string{"--stop-signal", "15", "--stop-timeout", "2", "--"}, tc.argv...)...)
			if state := serviceRunWait(t, fixture, 5*time.Second); state.ExitCode() != tc.code {
				t.Fatalf("exit=%d want=%d stderr=%q", state.ExitCode(), tc.code, fixture.stderr.String())
			}
		})
	}
}

func TestServiceRunReportsTheDirectChildsNaturalExitNotALaterOrphan(t *testing.T) {
	// Given a direct child that exits 7 while a background child keeps running.
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c",
		"sh -c 'sleep 5' & sleep 0.3; exit 7")

	// When the direct child exits on its own.
	state := serviceRunWait(t, fixture, 6*time.Second)

	// Then the helper reports the service's own status; the adopted orphan it
	// stops during cleanup must not replace it.
	if state.ExitCode() != 7 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunStopsStragglersAfterNaturalExit(t *testing.T) {
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	straggler := serviceScript(t, dir, "straggler.sh", `
trap 'echo TERM > `+marker+`; exit 0' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", "/bin/sh", "-c",
		"sh "+straggler+" & while [ ! -s "+ready+" ]; do sleep 0.01; done; exit 5")
	state := serviceRunWait(t, fixture, 5*time.Second)
	if state.ExitCode() != 5 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
	if got := serviceRead(t, marker); got != "TERM\n" {
		t.Fatalf("marker=%q", got)
	}
}
