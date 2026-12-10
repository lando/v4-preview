package main

import (
	"encoding/hex"
	"strings"
)

// The `exec-run` supervisor command line is one private wire contract, shared
// with `exec-signal` so a signal finds exactly the supervisor the host started:
//
//	exec-run --nonce <32 lowercase hex> [--tty] [--umask-if-zero <mask>] -- <argv>
type execSupervisorArgs struct {
	nonce    string
	tty      bool
	umask    int
	umaskSet bool
	argv     []string
}

func execNonceValid(nonce string) bool {
	decoded, err := hex.DecodeString(nonce)
	return err == nil && len(decoded) == 16 && strings.ToLower(nonce) == nonce
}

func parseExecSupervisorArgs(args []string) (execSupervisorArgs, bool) {
	if len(args) < 2 || args[0] != "--nonce" || !execNonceValid(args[1]) {
		return execSupervisorArgs{}, false
	}
	spec := execSupervisorArgs{nonce: args[1]}
	index := 2
	if index < len(args) && args[index] == "--tty" {
		spec.tty = true
		index++
	}
	if index < len(args) && args[index] == execUmaskIfZeroFlag {
		if index+1 >= len(args) {
			return execSupervisorArgs{}, false
		}
		mask, ok := parseExecUmask(args[index+1])
		if !ok {
			return execSupervisorArgs{}, false
		}
		spec.umask, spec.umaskSet = mask, true
		index += 2
	}
	if index >= len(args) || args[index] != "--" {
		return execSupervisorArgs{}, false
	}
	argv := args[index+1:]
	if len(argv) == 0 || argv[0] == "" {
		return execSupervisorArgs{}, false
	}
	spec.argv = argv
	return spec, true
}
