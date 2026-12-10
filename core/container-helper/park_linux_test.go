package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The holder owns Wait4, so it runs in a child process, as service-run does.
func TestParkProcess(t *testing.T) {
	if os.Getenv("LANDO_TEST_PARK") != "1" {
		return
	}
	if orphanMarker := os.Getenv("LANDO_TEST_PARK_ORPHAN"); orphanMarker != "" {
		// Stand in for PID 1: adopt the orphan a process run in the container leaves behind.
		if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 36, 1, 0, 0, 0, 0); errno != 0 {
			os.Exit(125)
		}
		process, err := os.StartProcess("/bin/sh", []string{"sh", "-c", "(sleep 2; echo done > " + orphanMarker + ") & exit 0"}, &os.ProcAttr{})
		if err != nil {
			os.Exit(125)
		}
		_ = process.Release()
	}
	signals := parkSignals()
	_ = os.WriteFile(os.Getenv("LANDO_TEST_PARK_READY"), []byte("ready"), 0o644)
	os.Exit(holdParked(signals))
}

func parkStart(t *testing.T, env ...string) (*serviceRunFixture, string) {
	t.Helper()
	ready := filepath.Join(t.TempDir(), "ready")
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, "-test.run=^TestParkProcess$")
	cmd.Env = append(append(os.Environ(), "LANDO_TEST_PARK=1", "LANDO_TEST_PARK_READY="+ready), env...)
	out, stderr := new(bytes.Buffer), new(bytes.Buffer)
	cmd.Stdout, cmd.Stderr = out, stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	fixture := &serviceRunFixture{cmd, make(chan error, 1), out, stderr}
	go func() { fixture.done <- cmd.Wait() }()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		select {
		case <-fixture.done:
		case <-time.After(2 * time.Second):
		}
	})
	serviceWaitFileWithStderr(t, fixture, ready, 5*time.Second)
	return fixture, ready
}

func parkRunning(fixture *serviceRunFixture) bool {
	select {
	case err := <-fixture.done:
		fixture.done <- err
		return false
	default:
		return true
	}
}

func TestParkExitsZeroOnStopSignals(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGQUIT} {
		t.Run(sig.String(), func(t *testing.T) {
			fixture, _ := parkStart(t)
			serviceRunStop(t, fixture, sig)
			state := serviceRunWait(t, fixture, 2*time.Second)
			if state.ExitCode() != 0 || state.Sys().(syscall.WaitStatus).Signaled() {
				t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
			}
		})
	}
}

func TestParkIgnoresToolingSignals(t *testing.T) {
	fixture, _ := parkStart(t)
	for _, sig := range []syscall.Signal{syscall.SIGHUP, syscall.SIGUSR1, syscall.SIGUSR2, syscall.SIGWINCH} {
		serviceRunStop(t, fixture, sig)
	}
	time.Sleep(200 * time.Millisecond)
	if !parkRunning(fixture) {
		t.Fatalf("holder exited on a tooling signal; stderr=%q", fixture.stderr.String())
	}
	serviceRunStop(t, fixture, syscall.SIGTERM)
	if state := serviceRunWait(t, fixture, 2*time.Second); state.ExitCode() != 0 {
		t.Fatalf("exit=%d", state.ExitCode())
	}
}

// parkChildren lists processes whose parent is pid, zombies included.
func parkChildren(t *testing.T, pid int) []int {
	t.Helper()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}
	var children []int
	for _, entry := range entries {
		child, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if err != nil {
			continue
		}
		if parent, err := execStatParent(string(data), child); err == nil && parent == pid {
			children = append(children, child)
		}
	}
	return children
}

func TestParkReapsAdoptedOrphans(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "orphan-done")
	fixture, _ := parkStart(t, "LANDO_TEST_PARK_ORPHAN="+marker)
	pid := fixture.cmd.Process.Pid
	// The shell has exited by now; what remains under the holder is the adopted orphan.
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(marker); err == nil || len(parkChildren(t, pid)) == 0 {
		t.Fatal("the orphan was never adopted by the holder")
	}
	serviceWaitFile(t, marker, 4*time.Second)
	deadline := time.Now().Add(2 * time.Second)
	for children := parkChildren(t, pid); len(children) > 0; children = parkChildren(t, pid) {
		if time.Now().After(deadline) {
			t.Fatalf("holder left children unreaped: %v", children)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !parkRunning(fixture) {
		t.Fatal("holder exited while reaping")
	}
}

func TestParkRefusesArguments(t *testing.T) {
	var stderr bytes.Buffer
	code := dispatch("lando-park", []string{"park", "sleep", "1"}, helperIO{stdout: new(bytes.Buffer), stderr: &stderr})
	if code != 64 || !strings.Contains(stderr.String(), parkUsage) {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}
}
