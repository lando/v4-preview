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
		cols     uint16
		rows     uint16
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
			name: "terminal",
			args: []string{"--nonce", nonce, "--tty", "120x40", "--", "payload"},
			ok:   true,
			tty:  true,
			cols: 120,
			rows: 40,
			argv: []string{"payload"},
		},
		{
			name:     "terminal umask",
			args:     []string{"--nonce", nonce, "--tty", "80x24", "--umask-if-zero", "0022", "--", "payload", "-a"},
			ok:       true,
			tty:      true,
			cols:     80,
			rows:     24,
			umask:    0o022,
			umaskSet: true,
			argv:     []string{"payload", "-a"},
		},
		{
			name: "terminal maximum size",
			args: []string{"--nonce", nonce, "--tty", "65535x65535", "--", "payload"},
			ok:   true,
			tty:  true,
			cols: 65535,
			rows: 65535,
			argv: []string{"payload"},
		},
		{name: "missing nonce", args: []string{"--", "payload"}},
		{name: "nonce not first", args: []string{"--umask-if-zero", "0022", "--nonce", nonce, "--", "payload"}},
		{name: "tty before nonce", args: []string{"--tty", "80x24", "--nonce", nonce, "--", "payload"}},
		{name: "tty after umask", args: []string{"--nonce", nonce, "--umask-if-zero", "0022", "--tty", "80x24", "--", "payload"}},
		{name: "tty repeated", args: []string{"--nonce", nonce, "--tty", "80x24", "--tty", "80x24", "--", "payload"}},
		{name: "tty without value", args: []string{"--nonce", nonce, "--tty", "--", "payload"}},
		{name: "tty without separator", args: []string{"--nonce", nonce, "--tty", "80x24", "payload"}},
		{name: "tty zero columns", args: []string{"--nonce", nonce, "--tty", "0x24", "--", "payload"}},
		{name: "tty zero rows", args: []string{"--nonce", nonce, "--tty", "80x0", "--", "payload"}},
		{name: "tty zero pair", args: []string{"--nonce", nonce, "--tty", "0x0", "--", "payload"}},
		{name: "tty missing columns", args: []string{"--nonce", nonce, "--tty", "x24", "--", "payload"}},
		{name: "tty missing rows", args: []string{"--nonce", nonce, "--tty", "80x", "--", "payload"}},
		{name: "tty uppercase separator", args: []string{"--nonce", nonce, "--tty", "80X24", "--", "payload"}},
		{name: "tty over maximum", args: []string{"--nonce", nonce, "--tty", "65536x24", "--", "payload"}},
		{name: "tty extra dimension", args: []string{"--nonce", nonce, "--tty", "80x24x5", "--", "payload"}},
		{name: "tty signed", args: []string{"--nonce", nonce, "--tty", "+80x24", "--", "payload"}},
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
			if spec.nonce != nonce || spec.tty != tc.tty || spec.cols != tc.cols || spec.rows != tc.rows ||
				spec.umask != tc.umask || spec.umaskSet != tc.umaskSet {
				t.Fatalf("spec=%+v", spec)
			}
			if strings.Join(spec.argv, "|") != strings.Join(tc.argv, "|") {
				t.Fatalf("argv=%q want %q", spec.argv, tc.argv)
			}
		})
	}
}
