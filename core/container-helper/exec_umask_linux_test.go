package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// Engines that leak umask 0000 into execs are the case compensation exists for, so it is the default.
func execTestInheritUmask() {
	mask := 0
	if text := os.Getenv("LANDO_TEST_EXEC_INHERITED_UMASK"); text != "" {
		parsed, ok := parseExecUmask(text)
		if !ok {
			os.Exit(125)
		}
		mask = parsed
	}
	syscall.Umask(mask)
}

func TestExecDirectProcess(t *testing.T) {
	if os.Getenv("LANDO_TEST_EXEC_DIRECT") != "1" {
		return
	}
	execTestInheritUmask()
	for i, arg := range os.Args {
		if arg == "--" {
			os.Exit(runExecDirect(os.Args[i+1:], helperIO{os.Stdin, os.Stdout, os.Stderr, nil}))
		}
	}
	os.Exit(125)
}

type execDirectResult struct {
	code           int
	stdout, stderr string
}

func execDirectRun(t *testing.T, helperArgs ...string) execDirectResult {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, append([]string{"-test.run=^TestExecDirectProcess$", "--"}, helperArgs...)...)
	cmd.Env = append(os.Environ(), "LANDO_TEST_EXEC_DIRECT=1")
	out, stderr := new(bytes.Buffer), new(bytes.Buffer)
	cmd.Stdout, cmd.Stderr = out, stderr
	err = cmd.Run()
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		t.Fatal(err)
	}
	return execDirectResult{cmd.ProcessState.ExitCode(), out.String(), stderr.String()}
}

type execUmaskCase struct {
	name, inherited string
	mode            os.FileMode
}

var execUmaskCases = []execUmaskCase{
	{"world-writable inherited umask is replaced", "0000", 0644},
	{"container umask is kept", "0077", 0600},
}

func createdMode(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func TestExecRunUmaskIfZero(t *testing.T) {
	for _, tc := range execUmaskCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LANDO_TEST_EXEC_INHERITED_UMASK", tc.inherited)
			path := filepath.Join(t.TempDir(), "created")
			f := execRunStartArgs(t, "--umask-if-zero", "0022", "--", "/bin/sh", "-c", ": > "+path)
			if state := execRunWait(t, f, 2*time.Second); state.ExitCode() != 0 {
				t.Fatalf("exit=%d stderr=%q", state.ExitCode(), f.stderr.String())
			}
			if mode := createdMode(t, path); mode != tc.mode {
				t.Fatalf("created mode=%o want=%o", mode, tc.mode)
			}
		})
	}
}

func TestExecRunUmaskPreservesDirectLaunchFailures(t *testing.T) {
	text := filepath.Join(t.TempDir(), "text")
	if err := os.WriteFile(text, []byte("exit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		program, message string
		code             int
	}{
		{"lando-no-such-command", "command not found", 127},
		{text, "cannot execute", 126},
	} {
		t.Run(tc.message, func(t *testing.T) {
			f := execRunStartArgs(t, "--umask-if-zero", "0022", "--", tc.program)
			state := execRunWait(t, f, 2*time.Second)
			if state.ExitCode() != tc.code || f.stderr.String() != "lando: "+tc.program+": "+tc.message+"\n" {
				t.Fatalf("exit=%d stderr=%q", state.ExitCode(), f.stderr.String())
			}
		})
	}
}

func TestExecDirectUmaskIfZero(t *testing.T) {
	for _, tc := range execUmaskCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LANDO_TEST_EXEC_INHERITED_UMASK", tc.inherited)
			path := filepath.Join(t.TempDir(), "created")
			result := execDirectRun(t, "--umask-if-zero", "0022", "--", "/bin/sh", "-c", ": > "+path)
			if result.code != 0 {
				t.Fatalf("exit=%d stderr=%q", result.code, result.stderr)
			}
			if mode := createdMode(t, path); mode != tc.mode {
				t.Fatalf("created mode=%o want=%o", mode, tc.mode)
			}
		})
	}
}

func TestExecDirectReplacesItselfWithTheCommand(t *testing.T) {
	result := execDirectRun(t, "--umask-if-zero", "0022", "--", "/bin/sh", "-c", `printf '%s|' "$0" "$@"; exit 23`, "argv0", "it's", "", "-c")
	if result.code != 23 || result.stdout != "argv0|it's||-c|" {
		t.Fatalf("exit=%d stdout=%q stderr=%q", result.code, result.stdout, result.stderr)
	}
}

func TestExecDirectReportsLaunchFailures(t *testing.T) {
	text := filepath.Join(t.TempDir(), "text")
	if err := os.WriteFile(text, []byte("exit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		program, message string
		code             int
	}{
		{"lando-no-such-command", "command not found", 127},
		{text, "cannot execute", 126},
	} {
		t.Run(tc.message, func(t *testing.T) {
			result := execDirectRun(t, "--umask-if-zero", "0022", "--", tc.program)
			if result.code != tc.code || result.stderr != "lando: "+tc.program+": "+tc.message+"\n" {
				t.Fatalf("exit=%d stderr=%q", result.code, result.stderr)
			}
		})
	}
}

func TestApplyUmaskAndCommandArgsRejectsMalformedUmask(t *testing.T) {
	for _, args := range [][]string{
		{"--umask-if-zero", "0999", "--", "true"},
		{"--umask-if-zero", "022", "--", "true"},
		{"--umask-if-zero", "0022", "true"},
		{"--"},
	} {
		if _, ok := applyUmaskAndCommandArgs(args); ok {
			t.Fatalf("accepted %q", args)
		}
	}
}
