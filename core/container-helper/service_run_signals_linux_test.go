package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunCustomStopSignalAndForwarding(t *testing.T) {
	dir := t.TempDir()
	ready, usr1, term := filepath.Join(dir, "ready"), filepath.Join(dir, "usr1"), filepath.Join(dir, "term")
	child := serviceScript(t, dir, "child.sh", `
trap 'echo USR1 > `+usr1+`' USR1
trap 'echo TERM > `+term+`' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "10", "--stop-timeout", "2", "--", child)
	execTestWaitFile(t, ready)
	at := serviceRunStop(t, fixture, syscall.SIGUSR1)
	serviceWaitFile(t, usr1, 2*time.Second)
	time.Sleep(200 * time.Millisecond)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, term, 2*time.Second)
	state := serviceRunWait(t, fixture, 3*time.Second)
	if state.ExitCode() != 137 {
		t.Fatalf("exit=%d", state.ExitCode())
	}
	// TERM started no second deadline: the kill still lands one budget (2s) after USR1.
	if elapsed := time.Since(at); elapsed > 2600*time.Millisecond {
		t.Fatalf("exit after %s: TERM re-armed the deadline", elapsed)
	}
}

func TestServiceRunForwardsOtherSignalsToTheDirectChildOnly(t *testing.T) {
	dir := t.TempDir()
	ready, hup, winch, leafHup := filepath.Join(dir, "ready"), filepath.Join(dir, "hup"), filepath.Join(dir, "winch"), filepath.Join(dir, "leaf-hup")
	leaf := serviceScript(t, dir, "leaf.sh", `
trap 'echo HUP > `+leafHup+`' HUP
while :; do sleep 0.02; done`)
	child := serviceScript(t, dir, "child.sh", `
trap 'echo HUP > `+hup+`' HUP
trap 'echo WINCH > `+winch+`' WINCH
sh `+leaf+` &
trap '' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", child)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGHUP)
	serviceRunStop(t, fixture, syscall.SIGWINCH)
	serviceWaitFile(t, hup, 2*time.Second)
	serviceWaitFile(t, winch, 2*time.Second)
	time.Sleep(200 * time.Millisecond)
	if _, err := os.Stat(leafHup); err == nil {
		t.Fatal("HUP reached a descendant, not only the direct child")
	}
	serviceRunStop(t, fixture, syscall.SIGTERM)
	if state := serviceRunWait(t, fixture, 3*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d", state.ExitCode())
	}
}

func TestServiceRunArmsOnASignalOutsideTheForwardSet(t *testing.T) {
	// SIGALRM is not one of the fixed forwarded signals: the helper must still
	// catch it and start a graceful stop instead of dying from it.
	dir := t.TempDir()
	ready, marker := filepath.Join(dir, "ready"), filepath.Join(dir, "term")
	child := serviceScript(t, dir, "child.sh", `
trap 'echo ALRM > `+marker+`; exit 0' ALRM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "14", "--stop-timeout", "2", "--", child)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGALRM)
	state := serviceRunWait(t, fixture, 5*time.Second)
	if state.ExitCode() != 0 || state.Sys().(syscall.WaitStatus).Signaled() {
		t.Fatalf("exit=%d signaled=%v stderr=%q", state.ExitCode(), state.Sys().(syscall.WaitStatus).Signaled(), fixture.stderr.String())
	}
	if got := serviceRead(t, marker); got != "ALRM\n" {
		t.Fatalf("marker=%q", got)
	}
}

func TestServiceRunArmsOnARealtimeSignal(t *testing.T) {
	// The default action for a realtime signal terminates the child, so the
	// helper's 128+signal status proves it survived the signal and started the
	// stop window instead of being killed by it.
	fixture := serviceRunStart(t, nil, "--stop-signal", "38", "--stop-timeout", "2", "--", "/bin/sh", "-c", "while :; do sleep 0.02; done")
	time.Sleep(100 * time.Millisecond)
	serviceRunStop(t, fixture, syscall.Signal(38))
	state := serviceRunWait(t, fixture, 5*time.Second)
	status, ok := state.Sys().(syscall.WaitStatus)
	if !ok {
		t.Fatalf("wait status: %v", state.Sys())
	}
	if status.Signaled() {
		t.Fatalf("the helper died from the stop signal itself: %v", status.Signal())
	}
	if state.ExitCode() != 128+38 {
		t.Fatalf("exit=%d want %d", state.ExitCode(), 128+38)
	}
}

func TestServiceRunSwallowsRepeatedStopSignals(t *testing.T) {
	dir := t.TempDir()
	ready, records := filepath.Join(dir, "ready"), filepath.Join(dir, "records")
	child := serviceScript(t, dir, "child.sh", `
trap 'echo TERM >> `+records+`' TERM
echo ready > `+ready+`
while :; do sleep 0.02; done`)
	fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", child)
	execTestWaitFile(t, ready)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceWaitFile(t, records, 2*time.Second)
	time.Sleep(150 * time.Millisecond)
	// A later stop signal must not reach the child again: it already has one.
	serviceRunStop(t, fixture, syscall.SIGTERM)
	serviceRunStop(t, fixture, syscall.SIGTERM)
	time.Sleep(300 * time.Millisecond)
	if got := strings.Count(serviceRead(t, records), "TERM"); got != 1 {
		t.Fatalf("deliveries=%d want 1: a repeated stop signal was re-forwarded", got)
	}
	if state := serviceRunWait(t, fixture, 4*time.Second); state.ExitCode() != 137 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}
