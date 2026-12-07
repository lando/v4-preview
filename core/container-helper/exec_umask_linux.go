package main

import (
	"strconv"
	"syscall"
)

// Engines can hand an exec umask 0000 (world-writable files). The host passes the
// replacement; any other inherited umask is the container's own choice and stays.
const execUmaskIfZeroFlag = "--umask-if-zero"

func parseExecUmask(text string) (int, bool) {
	mask, err := strconv.ParseUint(text, 8, 9)
	return int(mask), err == nil && len(text) == 4
}

// applyUmaskAndCommandArgs consumes `[--umask-if-zero M] -- <argv>` and sets the
// process umask by that rule before returning argv.
func applyUmaskAndCommandArgs(args []string) ([]string, bool) {
	if len(args) >= 2 && args[0] == execUmaskIfZeroFlag {
		mask, ok := parseExecUmask(args[1])
		if !ok {
			return nil, false
		}
		if inherited := syscall.Umask(mask); inherited != 0 {
			syscall.Umask(inherited)
		}
		args = args[2:]
	}
	if len(args) < 2 || args[0] != "--" {
		return nil, false
	}
	return args[1:], true
}

// runExecDirect replaces the helper with the command, so a TTY exec keeps the
// engine's terminal, signals, and exit status untouched.
func runExecDirect(args []string, streams helperIO) int {
	argv, ok := applyUmaskAndCommandArgs(args)
	if !ok {
		return 64
	}
	path, err := execLookPath(argv[0])
	if err == nil {
		err = syscall.Exec(path, argv, syscall.Environ())
	}
	return execLaunchFailure(streams, argv[0], err)
}
