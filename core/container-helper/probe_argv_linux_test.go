//go:build linux

package main

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestProbeTCPRunsTrailingArgvAfterDial(t *testing.T) {
	t.Parallel()
	binary := execTestHelperBinary(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	host, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(
		binary,
		"probe-tcp", "--host", host, "--port", port, "--timeout", "2", "--",
		"/bin/sh", "-c", `printf "%s\n" "$@"; printf "%s:%s\n" "$LANDO_PROBE_HOST" "$LANDO_PROBE_PORT"; exit 37`,
		"client", "two words", "$(exit 9)",
	)
	cmd.Env = append(os.Environ(), "LANDO_PROBE_HOST=wrong-host", "LANDO_PROBE_PORT=1")
	output, err := cmd.Output()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 37 {
		t.Fatalf("exit=%v err=%v stdout=%q", cmd.ProcessState, err, output)
	}
	if got := string(output); got != "two words\n$(exit 9)\n"+host+":"+port+"\n" {
		t.Fatalf("stdout=%q", got)
	}
}

func TestProbeTCPDoesNotRunTrailingArgvWhenDialFails(t *testing.T) {
	t.Parallel()
	binary := execTestHelperBinary(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	_ = ln.Close()
	cmd := exec.Command(
		binary,
		"probe-tcp", "--host", host, "--port", port, "--timeout", "1", "--",
		"/bin/sh", "-c", "echo ran",
	)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 1 {
		t.Fatalf("exit=%v err=%v", cmd.ProcessState, err)
	}
	if stdout.Len() != 0 {
		t.Fatalf("trailing argv ran: stdout=%q", stdout.String())
	}
	if got := strings.TrimSpace(stderr.String()); got != "connection refused" {
		t.Fatalf("stderr=%q", got)
	}
}

func TestProbeTCPReportsMissingTrailingProgram(t *testing.T) {
	t.Parallel()
	binary := execTestHelperBinary(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	host, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(t.TempDir(), "missing-probe-program")
	cmd := exec.Command(binary, "probe-tcp", "--host", host, "--port", port, "--timeout", "1", "--", missing)
	output, err := cmd.CombinedOutput()
	if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 127 {
		t.Fatalf("exit=%v err=%v output=%q", cmd.ProcessState, err, output)
	}
	if got := strings.TrimSpace(string(output)); got != "lando: "+missing+": command not found" {
		t.Fatalf("output=%q", got)
	}
}
