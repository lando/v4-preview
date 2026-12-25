package main

import (
	"bytes"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// service-run owns Wait4, so run it in a child process for the same reason
// exec-run does: it must never compete with the Go test runner's reaper.
func TestServiceRunProcess(t *testing.T) {
	// Handler-child mode: a different executable with its own TERM handler, used
	// by the descent tests in place of a second shell.
	if marker := os.Getenv("LANDO_TEST_SERVICE_CHILD"); marker != "" {
		handled := make(chan os.Signal, 1)
		signal.Notify(handled, syscall.SIGTERM)
		_ = os.WriteFile(os.Getenv("LANDO_TEST_SERVICE_CHILD_READY"), []byte("ready"), 0o644)
		<-handled
		_ = os.WriteFile(marker, []byte("stopped SIGTERM 0\n"), 0o644)
		os.Exit(0)
	}
	if os.Getenv("LANDO_TEST_SERVICE_RUN") != "1" {
		return
	}
	for index, arg := range os.Args {
		if arg != "--" {
			continue
		}
		probes := defaultServiceRunProbes()
		if root := os.Getenv("LANDO_TEST_SERVICE_PROC_ROOT"); root != "" {
			probes.scan = func() ([]execProcessRecord, error) { return execProcessRecordsAt(root, 73) }
		}
		if dir := os.Getenv("LANDO_TEST_QUEUED_STOP_DIR"); dir != "" {
			// Only this fixture process owns the pipe. Its child inherits the reader.
			reader, release, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			os.Stdin = reader
			inner := probes.scan
			scans := 0
			probes.scan = func() ([]execProcessRecord, error) {
				scans++
				switch scans {
				case 1:
					// The pre-launch scan runs after signal.Notify has returned.
					if err := os.WriteFile(filepath.Join(dir, "started"), []byte("started"), 0o644); err != nil {
						t.Fatal(err)
					}
					serviceWaitFile(t, filepath.Join(dir, "release"), 3*time.Second)
					// EOF bounds the child's read even if the stop is lost.
					time.AfterFunc(time.Second, func() { _ = release.Close() })
				case 2:
					if _, err := release.WriteString("go\n"); err != nil {
						t.Fatal(err)
					}
				}
				return inner()
			}
		}
		if faultFile := os.Getenv("LANDO_TEST_SERVICE_EXE_FAULT_PID_FILE"); faultFile != "" {
			// Fail the executable read for one pid only, so a test can prove the
			// unreadable-link fallback rather than two unknown links comparing equal.
			probes.exe = func(pid int) (string, error) {
				recorded, err := os.ReadFile(faultFile)
				if err == nil && strings.TrimSpace(string(recorded)) == strconv.Itoa(pid) {
					return "", syscall.EACCES
				}
				return execProcessExe("/proc", pid)
			}
		}
		os.Exit(
			runServiceRunWithProbes(
				os.Args[index+1:],
				helperIO{os.Stdin, os.Stdout, os.Stderr, nil},
				probes,
			),
		)
	}
	os.Exit(125)
}

// serviceWaitFileWithStderr waits for a marker and reports the supervisor's own
// stderr when it never appears, which distinguishes a missed signal from a
// supervisor that fell back.
func serviceWaitFileWithStderr(t *testing.T, fixture *serviceRunFixture, path string, limit time.Duration) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if info, err := os.Stat(path); err == nil && info.Size() > 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("no %s after %s; stderr=%q", path, limit, fixture.stderr.String())
}

type serviceRunFixture struct {
	cmd            *exec.Cmd
	done           chan error
	stdout, stderr *bytes.Buffer
}

// serviceRunStart launches the supervisor with helper arguments that begin at
// the --stop-signal flag.
func serviceRunStart(t *testing.T, env []string, args ...string) *serviceRunFixture {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, append([]string{"-test.run=^TestServiceRunProcess$", "--"}, args...)...)
	cmd.Env = append(append(os.Environ(), "LANDO_TEST_SERVICE_RUN=1"), env...)
	out, stderr := new(bytes.Buffer), new(bytes.Buffer)
	cmd.Stdout, cmd.Stderr = out, stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	fixture := &serviceRunFixture{cmd, make(chan error, 1), out, stderr}
	go func() { fixture.done <- cmd.Wait() }()
	t.Cleanup(func() {
		select {
		case <-fixture.done:
		case <-time.After(5 * time.Second):
			// Orphaned descendants can keep the inherited stdio pipes open, so a
			// killed helper may never produce a Wait result. Bound the wait.
			_ = cmd.Process.Kill()
			select {
			case <-fixture.done:
			case <-time.After(2 * time.Second):
			}
		}
	})
	return fixture
}

func serviceRunWait(t *testing.T, fixture *serviceRunFixture, timeout time.Duration) *os.ProcessState {
	t.Helper()
	select {
	case err := <-fixture.done:
		fixture.done <- err
		if err == nil {
			return fixture.cmd.ProcessState
		}
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ProcessState
		}
		t.Fatalf("wait: %v", err)
	case <-time.After(timeout):
		t.Fatalf("helper did not exit; stdout=%q stderr=%q", fixture.stdout.String(), fixture.stderr.String())
	}
	return nil
}

func serviceRunStop(t *testing.T, fixture *serviceRunFixture, sig syscall.Signal) time.Time {
	t.Helper()
	at := time.Now()
	if err := fixture.cmd.Process.Signal(sig); err != nil {
		t.Fatal(err)
	}
	return at
}

func serviceScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// serviceWaitFile waits for a non-empty file and reports when it was first seen.
func serviceWaitFile(t *testing.T, path string, limit time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(limit)
	for time.Now().Before(deadline) {
		if info, err := os.Stat(path); err == nil && info.Size() > 0 {
			return time.Now()
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("no %s after %s", path, limit)
	return time.Time{}
}

func serviceRead(t *testing.T, path string) string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(content)
}
