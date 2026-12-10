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

func TestExecRunTTYReturnsThePayloadStatus(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/bin/sh", "-c", "exit 42")
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 42 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
}

func TestExecRunTTYLaunchFailures(t *testing.T) {
	text := filepath.Join(t.TempDir(), "text")
	if err := os.WriteFile(text, []byte("exit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	blockedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(blockedDir, "blocked-payload"), []byte("exit 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, program, message string
		path                   string
		code                   int
	}{
		{name: "missing-path", program: "/definitely-no-such-executable", message: "command not found", code: 127},
		{name: "missing-PATH", program: "lando-no-such-command", message: "command not found", code: 127},
		{name: "permission", program: text, message: "cannot execute", code: 126},
		{name: "permission-PATH", program: "blocked-payload", message: "cannot execute", path: blockedDir, code: 126},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.path != "" {
				t.Setenv("PATH", tc.path)
			}
			f := execRunStartArgs(t, "--tty", "80x24", "--", tc.program)
			if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != tc.code {
				t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
			}
			if f.stdout.Len() != 0 {
				t.Fatalf("diagnostics leaked into the terminal: %q", f.stdout.String())
			}
			want := "lando: " + tc.program + ": " + tc.message + "\n"
			if got := f.stderr.String(); got != want {
				t.Fatalf("stderr %q want %q", got, want)
			}
		})
	}
}

func TestExecRunTTYPTYSetupFailure(t *testing.T) {
	previous := execPTYDevice
	execPTYDevice = "/dev/null"
	t.Cleanup(func() { execPTYDevice = previous })
	spec, ok := parseExecSupervisorArgs([]string{"--nonce", execTestNonce, "--tty", "80x24", "--", "/bin/sh", "-c", "exit 0"})
	if !ok {
		t.Fatal("fixture argv is not a supervisor command line")
	}
	stderr, err := os.CreateTemp(t.TempDir(), "stderr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stderr.Close() })
	if code := runExecTTY(spec, helperIO{os.Stdin, os.Stdout, stderr, nil}, execDescendants); code != 125 {
		t.Fatalf("code=%d", code)
	}
	message, err := os.ReadFile(stderr.Name())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(message), "lando: exec-run --tty: cannot allocate a terminal:") {
		t.Fatalf("stderr=%q", message)
	}
}

func TestExecRunTTYPreservesTheExecEnvironment(t *testing.T) {
	t.Setenv("spring.profiles.active", "dev")
	t.Setenv("MY-FLAG", "1")
	f := execRunStartArgs(t, "--tty", "80x24", "--", "/usr/bin/env")
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 0 {
		t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
	}
	output := strings.ReplaceAll(f.stdout.String(), "\r\n", "\n")
	for _, entry := range []string{"spring.profiles.active=dev\n", "MY-FLAG=1\n"} {
		if !strings.Contains(output, entry) {
			t.Fatalf("environment %q missing from %q", entry, output)
		}
	}
}

func TestExecRunTTYTakesACommandWordLiterally(t *testing.T) {
	f := execRunStartArgs(t, "--tty", "80x24", "--", "-a", "renamed", "/usr/bin/printf", "ran")
	if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 127 {
		t.Fatalf("exit=%d", st.ExitCode())
	}
	if f.stdout.Len() != 0 {
		t.Fatalf("a leading -a was parsed as exec options: %q", f.stdout.String())
	}
	if got := f.stderr.String(); got != "lando: -a: command not found\n" {
		t.Fatalf("stderr %q", got)
	}
}

func TestExecRunTTYUmaskIfZero(t *testing.T) {
	for _, tc := range execUmaskCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("LANDO_TEST_EXEC_INHERITED_UMASK", tc.inherited)
			path := filepath.Join(t.TempDir(), "created")
			f := execRunStartArgs(t, "--tty", "80x24", "--umask-if-zero", "0022", "--", "/bin/sh", "-c", ": > "+path)
			if st := execRunWait(t, f, 6*time.Second); st.ExitCode() != 0 {
				t.Fatalf("exit=%d stderr=%q", st.ExitCode(), f.stderr.String())
			}
			if mode := createdMode(t, path); mode != tc.mode {
				t.Fatalf("created mode=%o want=%o", mode, tc.mode)
			}
		})
	}
}

// TestExecRunTTYAllowsANonRootUser proves the helper allocates its own pty for
// a container user that is not root, which is how most services run.
func TestExecRunTTYAllowsANonRootUser(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the test must start as root to drop to uid 1000")
	}
	// The test's own temp dir is 0700 root, so use a world-traversable one.
	root, err := os.MkdirTemp("", "lando-nonroot-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	if err := os.Chmod(root, 0o777); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "uid")
	binary := filepath.Join(root, "helper.test")
	source, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(binary, payload, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(binary, "-test.run=^TestExecRunProcess$", "--", "--nonce", execTestNonce, "--tty", "80x24", "--",
		"/bin/sh", "-c", "id -u > "+marker)
	cmd.Env = append(os.Environ(), "LANDO_TEST_EXEC_RUN=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: 1000, Gid: 1000}}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stdin.Close() })
	stderr := new(strings.Builder)
	cmd.Stderr = stderr
	err = cmd.Run()
	code := cmd.ProcessState.ExitCode()
	if code == 125 && strings.Contains(stderr.String(), "cannot allocate a terminal") {
		t.Skipf("this container's devpts rejects uid 1000: %s", strings.TrimSpace(stderr.String()))
	}
	if err != nil {
		t.Fatalf("state=%v stderr=%q", cmd.ProcessState, stderr.String())
	}
	if got := strings.TrimSpace(string(execTestWaitFile(t, marker))); got != strconv.Itoa(1000) {
		t.Fatalf("payload uid %q", got)
	}
}
