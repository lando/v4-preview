package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExecRunTTYReturnsThePayloadStatus(t *testing.T) {
	pty := openExecPTY(t)
	run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "/bin/sh", "-c", "exit 42")
	if code := run.wait(t, 6*time.Second); code != 42 {
		t.Fatalf("exit=%d", code)
	}
}

func TestExecRunTTYLaunchFailures(t *testing.T) {
	text := filepath.Join(t.TempDir(), "text")
	if err := os.WriteFile(text, []byte("exit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		program, message string
		code             int
	}{
		{"/definitely-no-such-executable", "command not found", 127},
		{text, "cannot execute", 126},
	} {
		t.Run(tc.message, func(t *testing.T) {
			pty := openExecPTY(t)
			run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", tc.program)
			if code := run.wait(t, 6*time.Second); code != tc.code {
				t.Fatalf("exit=%d", code)
			}
			want := "lando: " + tc.program + ": " + tc.message
			if got := strings.TrimSpace(strings.ReplaceAll(run.drain(t), "\r\n", "\n")); got != want {
				t.Fatalf("terminal output %q want %q", got, want)
			}
		})
	}
}

func TestExecRunTTYRequiresATerminal(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "--", "/bin/sh", "-c", "exit 0")
	st := execRunWait(t, f, 2*time.Second)
	if st.ExitCode() != 125 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	if !strings.Contains(f.stderr.String(), "lando: exec-run --tty: no terminal") {
		t.Fatalf("stderr=%q", f.stderr.String())
	}
}

func TestExecRunTTYPreservesTheExecEnvironment(t *testing.T) {
	t.Setenv("spring.profiles.active", "dev")
	t.Setenv("MY-FLAG", "1")
	pty := openExecPTY(t)
	run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "/usr/bin/env")
	if code := run.wait(t, 6*time.Second); code != 0 {
		t.Fatalf("exit=%d", code)
	}
	output := strings.ReplaceAll(run.drain(t), "\r\n", "\n")
	for _, entry := range []string{"spring.profiles.active=dev\n", "MY-FLAG=1\n"} {
		if !strings.Contains(output, entry) {
			t.Fatalf("environment %q missing from %q", entry, output)
		}
	}
}

func TestExecRunTTYTakesACommandWordLiterally(t *testing.T) {
	pty := openExecPTY(t)
	run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--", "-a", "renamed", "/usr/bin/printf", "ran")
	if code := run.wait(t, 6*time.Second); code != 127 {
		t.Fatalf("exit=%d", code)
	}
	output := strings.ReplaceAll(run.drain(t), "\r\n", "\n")
	if strings.Contains(output, "ran") {
		t.Fatalf("a leading -a was parsed as exec options: %q", output)
	}
	if !strings.Contains(output, "lando: -a: command not found") {
		t.Fatalf("terminal output %q", output)
	}
}

func TestExecRunTTYUmaskIfZero(t *testing.T) {
	for _, tc := range execUmaskCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LANDO_TEST_EXEC_INHERITED_UMASK", tc.inherited)
			path := filepath.Join(t.TempDir(), "created")
			pty := openExecPTY(t)
			run := pty.start(t, true, "--nonce", execTestNonce, "--tty", "--umask-if-zero", "0022", "--", "/bin/sh", "-c", ": > "+path)
			if code := run.wait(t, 6*time.Second); code != 0 {
				t.Fatalf("exit=%d", code)
			}
			if mode := createdMode(t, path); mode != tc.mode {
				t.Fatalf("created mode=%o want=%o", mode, tc.mode)
			}
		})
	}
}
