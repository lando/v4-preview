package main

import (
	"encoding/hex"
	"strconv"
	"strings"
)

// The `exec-run` supervisor command line is one private wire contract, shared
// with `exec-signal` so a signal finds exactly the supervisor the host started:
//
//	exec-run --nonce <32 lowercase hex> [--tty <cols>x<rows>] --umask-if-zero <mask> -- <argv>
type execSupervisorArgs struct {
	nonce    string
	tty      bool
	cols     uint16
	rows     uint16
	umask    int
	umaskSet bool
	argv     []string
}

func execNonceValid(nonce string) bool {
	decoded, err := hex.DecodeString(nonce)
	return err == nil && len(decoded) == 16 && strings.ToLower(nonce) == nonce
}

// parseExecSupervisorArgs accepts only that grammar, in that order.
func parseExecSupervisorArgs(args []string) (execSupervisorArgs, bool) {
	if len(args) < 2 || args[0] != "--nonce" || !execNonceValid(args[1]) {
		return execSupervisorArgs{}, false
	}
	spec := execSupervisorArgs{nonce: args[1]}
	index := 2
	if index < len(args) && args[index] == "--tty" {
		if index+1 >= len(args) {
			return execSupervisorArgs{}, false
		}
		cols, rows, ok := parseExecTerminalSize(args[index+1])
		if !ok {
			return execSupervisorArgs{}, false
		}
		spec.tty, spec.cols, spec.rows = true, cols, rows
		index += 2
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

// parseExecTerminalSize accepts the `--tty` value: `<cols>x<rows>`, each a
// decimal between 1 and 65535.
func parseExecTerminalSize(text string) (cols, rows uint16, ok bool) {
	colsText, rowsText, found := strings.Cut(text, "x")
	if !found {
		return 0, 0, false
	}
	if cols, ok = parseExecDimension(colsText); !ok {
		return 0, 0, false
	}
	rows, ok = parseExecDimension(rowsText)
	return cols, rows, ok
}

func parseExecDimension(text string) (uint16, bool) {
	value, err := strconv.ParseUint(text, 10, 16)
	return uint16(value), err == nil && value >= 1
}
