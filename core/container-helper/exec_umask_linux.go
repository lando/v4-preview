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

// applyExecUmask replaces a world-writable inherited umask with mask and keeps
// any other inherited umask.
func applyExecUmask(mask int) {
	if inherited := syscall.Umask(mask); inherited != 0 {
		syscall.Umask(inherited)
	}
}
