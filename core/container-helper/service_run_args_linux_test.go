package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestServiceRunLaunchFailures(t *testing.T) {
	for _, tc := range []struct {
		name, program, content, message string
		mode                            os.FileMode
		code                            int
	}{
		{name: "missing-path", program: "/definitely-no-such-executable", code: 127, message: "command not found"},
		{name: "permission", content: "not executable\n", mode: 0o600, code: 126, message: "cannot execute"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			program := tc.program
			if program == "" {
				program = filepath.Join(t.TempDir(), "payload")
				if err := os.WriteFile(program, []byte(tc.content), tc.mode); err != nil {
					t.Fatal(err)
				}
			}
			fixture := serviceRunStart(t, nil, "--stop-signal", "15", "--stop-timeout", "2", "--", program)
			state := serviceRunWait(t, fixture, 5*time.Second)
			if state.ExitCode() != tc.code {
				t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
			}
			if want := "lando: " + program + ": " + tc.message + "\n"; fixture.stderr.String() != want {
				t.Fatalf("stderr=%q want %q", fixture.stderr.String(), want)
			}
		})
	}
}

func TestServiceRunResolvesThroughARelativePathEntry(t *testing.T) {
	dir := t.TempDir()
	serviceScript(t, dir, "relative-payload", "exit 7")
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	relative, err := filepath.Rel(cwd, dir)
	if err != nil {
		t.Fatal(err)
	}
	fixture := serviceRunStart(
		t,
		[]string{"PATH=" + relative + string(os.PathListSeparator) + os.Getenv("PATH")},
		"--stop-signal", "15", "--stop-timeout", "2", "--", "relative-payload",
	)
	state := serviceRunWait(t, fixture, 5*time.Second)
	if state.ExitCode() != 7 {
		t.Fatalf("exit=%d stderr=%q", state.ExitCode(), fixture.stderr.String())
	}
}

func TestServiceRunArgumentContract(t *testing.T) {
	// Pinned literal: running containers execute the engine link, so this argv
	// shape may not change under them.
	options, ok := parseServiceRunArgs([]string{"--stop-signal", "15", "--stop-timeout", "10", "--", "/bin/sh", "-c", "node server.mjs"})
	if !ok {
		t.Fatal("contract argv rejected")
	}
	if options.stopSignal != syscall.SIGTERM || options.stopTimeout != 10*time.Second {
		t.Fatalf("options=%+v", options)
	}
	if strings.Join(options.argv, " ") != "/bin/sh -c node server.mjs" {
		t.Fatalf("argv=%q", options.argv)
	}
}

func TestServiceRunRejectsMalformedArguments(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"missing-separator", []string{"--stop-signal", "15", "--stop-timeout", "10"}},
		{"empty-argv", []string{"--stop-signal", "15", "--stop-timeout", "10", "--"}},
		{"missing-signal", []string{"--stop-timeout", "10", "--", "/bin/true"}},
		{"missing-timeout", []string{"--stop-signal", "15", "--", "/bin/true"}},
		{"unknown-flag", []string{"--stop-signal", "15", "--stop-timeout", "10", "--verbose", "--", "/bin/true"}},
		{"duplicate-signal", []string{"--stop-signal", "15", "--stop-signal", "15", "--stop-timeout", "10", "--", "/bin/true"}},
		{"timeout-overflow", []string{"--stop-signal", "15", "--stop-timeout", "9223372036854775807", "--", "/bin/true"}},
		{"timeout-just-over", []string{"--stop-signal", "15", "--stop-timeout", "9223372037", "--", "/bin/true"}},
		{"reserved-signal-32", []string{"--stop-signal", "32", "--stop-timeout", "10", "--", "/bin/true"}},
		{"reserved-signal-33", []string{"--stop-signal", "33", "--stop-timeout", "10", "--", "/bin/true"}},
		{"reserved-signal-chld", []string{"--stop-signal", "17", "--stop-timeout", "10", "--", "/bin/true"}},
		{"reserved-signal-urg", []string{"--stop-signal", "23", "--stop-timeout", "10", "--", "/bin/true"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, ok := parseServiceRunArgs(tc.args); ok {
				t.Fatal("malformed argv accepted")
			}
			var out, stderr bytes.Buffer
			if code := runServiceRun(tc.args, helperIO{stdout: &out, stderr: &stderr}); code != 64 {
				t.Fatalf("code=%d", code)
			}
		})
	}
}

func TestServiceRunSignalParser(t *testing.T) {
	for _, tc := range []struct {
		value string
		want  syscall.Signal
		ok    bool
	}{
		{"15", syscall.SIGTERM, true},
		{"1", syscall.SIGHUP, true},
		{"64", syscall.Signal(64), true},
		{"34", syscall.Signal(34), true},
		{"TERM", 0, false},
		{"SIGTERM", 0, false},
		{"0", 0, false},
		{"65", 0, false},
		{"1.5", 0, false},
		{"", 0, false},
		{"+15", 0, false},
		// Go's runtime owns 32 and 33, so signal.Notify never delivers them.
		{"32", 0, false},
		{"33", 0, false},
		// SIGCHLD is the reaper's wake-up; the Go runtime preempts with SIGURG.
		{"17", 0, false},
		{"23", 0, false},
	} {
		t.Run(tc.value, func(t *testing.T) {
			options, ok := parseServiceRunArgs([]string{"--stop-signal", tc.value, "--stop-timeout", "10", "--", "/bin/true"})
			if ok != tc.ok {
				t.Fatalf("ok=%v want=%v", ok, tc.ok)
			}
			if ok && options.stopSignal != tc.want {
				t.Fatalf("signal=%d want=%d", options.stopSignal, tc.want)
			}
		})
	}
}

func TestServiceRunAcceptsTheLargestRepresentableTimeout(t *testing.T) {
	options, ok := parseServiceRunArgs([]string{"--stop-signal", "15", "--stop-timeout", "9223372036", "--", "/bin/true"})
	if !ok {
		t.Fatal("the largest representable timeout was rejected")
	}
	if options.stopTimeout != time.Duration(9223372036)*time.Second {
		t.Fatalf("timeout=%s", options.stopTimeout)
	}
}

