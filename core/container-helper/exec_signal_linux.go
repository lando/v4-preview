package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

const execSignalNotFound = 3

type execSignalTarget struct {
	helper, nonce string
	signal        syscall.Signal
}

// execSignalMatches accepts exactly the supervisor command line the host
// starts, in either exec mode, through the one shared grammar.
func execSignalMatches(cmdline []byte, helper string, nonce string) bool {
	fields := bytes.Split(cmdline, []byte{0})
	if len(fields) < 2 || len(fields[len(fields)-1]) != 0 {
		return false
	}
	argv := make([]string, len(fields)-1)
	for index, field := range fields[:len(fields)-1] {
		argv[index] = string(field)
	}
	if len(argv) < 2 || argv[0] != helper || argv[1] != "exec-run" {
		return false
	}
	spec, ok := parseExecSupervisorArgs(argv[2:])
	return ok && spec.nonce == nonce
}

func runExecSignal(helper string, args []string) int {
	if len(args) != 3 || args[0] != "--nonce" || !execNonceValid(args[1]) {
		return 64
	}
	var sig syscall.Signal
	switch args[2] {
	case "INT":
		sig = syscall.SIGINT
	case "TERM":
		sig = syscall.SIGTERM
	default:
		return 64
	}
	status, err := os.ReadFile("/proc/self/status")
	if err != nil || execProcNamespaceStatus(string(status), os.Getpid()) != nil {
		return 125
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return 125
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 || pid == os.Getpid() {
			continue
		}
		// Pin the process before reading its identity. PID reuse must never
		// redirect the eventual signal to a different process.
		fd, _, errno := syscall.Syscall(434, uintptr(pid), 0, 0) // pidfd_open
		if errno == syscall.ESRCH {
			continue
		}
		if errno != 0 {
			return 125
		}
		code := execSignalCandidate(int(fd), filepath.Join("/proc", entry.Name()), execSignalTarget{helper, args[1], sig})
		closeErr := syscall.Close(int(fd))
		if closeErr != nil || code == 125 {
			return 125
		}
		if code == 0 {
			return 0
		}
	}
	return execSignalNotFound
}

func execSignalCandidate(fd int, root string, target execSignalTarget) int {
	var stat syscall.Stat_t
	if err := syscall.Stat(root, &stat); err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return execSignalNotFound
		}
		return 125
	}
	if os.Geteuid() != 0 && stat.Uid != uint32(os.Geteuid()) {
		return execSignalNotFound
	}
	cmdline, err := os.ReadFile(filepath.Join(root, "cmdline"))
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
		return execSignalNotFound
	}
	if err != nil {
		return 125
	}
	if !execSignalMatches(cmdline, target.helper, target.nonce) {
		return execSignalNotFound
	}
	_, _, errno := syscall.Syscall6(424, uintptr(fd), uintptr(target.signal), 0, 0, 0, 0) // pidfd_send_signal
	if errno == syscall.ESRCH {
		return execSignalNotFound
	}
	if errno != 0 {
		return 125
	}
	return 0
}
