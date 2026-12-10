package main

import (
	"strings"
	"testing"
)

func TestParseExecSupervisorArgs(t *testing.T) {
	nonce := execTestNonce
	for _, tc := range []struct {
		name     string
		args     []string
		ok       bool
		tty      bool
		umask    int
		umaskSet bool
		argv     []string
	}{
		{
			name: "piped",
			args: []string{"--nonce", nonce, "--", "payload", "a b"},
			ok:   true,
			argv: []string{"payload", "a b"},
		},
		{
			name:     "piped umask",
			args:     []string{"--nonce", nonce, "--umask-if-zero", "0022", "--", "payload"},
			ok:       true,
			umask:    0o022,
			umaskSet: true,
			argv:     []string{"payload"},
		},
		{
			name:  "terminal",
			args:  []string{"--nonce", nonce, "--tty", "--", "payload"},
			ok:    true,
			tty:   true,
			argv:  []string{"payload"},
		},
		{
			name:     "terminal umask",
			args:     []string{"--nonce", nonce, "--tty", "--umask-if-zero", "0022", "--", "payload", "-a"},
			ok:       true,
			tty:      true,
			umask:    0o022,
			umaskSet: true,
			argv:     []string{"payload", "-a"},
		},
		{name: "missing nonce", args: []string{"--", "payload"}},
		{name: "nonce not first", args: []string{"--umask-if-zero", "0022", "--nonce", nonce, "--", "payload"}},
		{name: "tty before nonce", args: []string{"--tty", "--nonce", nonce, "--", "payload"}},
		{name: "tty after umask", args: []string{"--nonce", nonce, "--umask-if-zero", "0022", "--tty", "--", "payload"}},
		{name: "tty repeated", args: []string{"--nonce", nonce, "--tty", "--tty", "--", "payload"}},
		{name: "tty without separator", args: []string{"--nonce", nonce, "--tty", "payload"}},
		{name: "nonce prefix", args: []string{"--nonce", nonce + "a", "--", "payload"}},
		{name: "uppercase nonce", args: []string{"--nonce", strings.ToUpper(nonce), "--", "payload"}},
		{name: "short nonce", args: []string{"--nonce", nonce[:30], "--", "payload"}},
		{name: "umask without value", args: []string{"--nonce", nonce, "--umask-if-zero", "--", "payload"}},
		{name: "invalid umask", args: []string{"--nonce", nonce, "--umask-if-zero", "0999", "--", "payload"}},
		{name: "short umask", args: []string{"--nonce", nonce, "--umask-if-zero", "022", "--", "payload"}},
		{name: "missing separator", args: []string{"--nonce", nonce, "payload"}},
		{name: "empty command", args: []string{"--nonce", nonce, "--"}},
		{name: "empty program", args: []string{"--nonce", nonce, "--", ""}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, ok := parseExecSupervisorArgs(tc.args)
			if ok != tc.ok {
				t.Fatalf("accepted=%v want %v", ok, tc.ok)
			}
			if !tc.ok {
				return
			}
			if spec.nonce != nonce || spec.tty != tc.tty || spec.umask != tc.umask || spec.umaskSet != tc.umaskSet {
				t.Fatalf("spec=%+v", spec)
			}
			if strings.Join(spec.argv, "|") != strings.Join(tc.argv, "|") {
				t.Fatalf("argv=%q want %q", spec.argv, tc.argv)
			}
		})
	}
}
