package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"
	"unsafe"
)

// runExecTTY supervises a payload that owns the engine's terminal: the payload
// inherits the helper's descriptors unchanged and holds the terminal's
// foreground process group, so keyboard signals and window changes reach it
// directly. The helper allocates no pty, never reads or writes the terminal
// after launch, and exists only to join the tree and report its status.
func runExecTTY(spec execSupervisorArgs, streams helperIO, scan func() ([]int, error)) int {
	inFile, inOK := streams.stdin.(*os.File)
	outFile, outOK := streams.stdout.(*os.File)
	errFile, errOK := streams.stderr.(*os.File)
	if !inOK || !outOK || !errOK {
		return 125
	}
	devices := []*os.File{inFile, outFile, errFile}
	ctty, ok := execControllingTerminal(devices)
	if !ok {
		fmt.Fprintln(errFile, "lando: exec-run --tty: no terminal on stdin, stdout, or stderr")
		return 125
	}
	if spec.umaskSet {
		applyExecUmask(spec.umask)
	}
	if !execBecomeSubreaper() {
		return 125
	}
	if _, err := scan(); err != nil {
		return 125
	}
	cancelSignals := make(chan os.Signal, 3)
	signal.Notify(cancelSignals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(cancelSignals)

	path, lookErr := execLookPath(spec.argv[0], os.Getenv("PATH"))
	if lookErr != nil {
		return execLaunchFailure(streams, spec.argv[0], lookErr)
	}
	// The payload becomes its own process group and the terminal's foreground
	// group. It keeps the helper's session: only the process group the kernel
	// delivers keyboard signals to changes.
	process, startErr := os.StartProcess(path, spec.argv, &os.ProcAttr{
		Env:   os.Environ(),
		Files: devices,
		Sys: &syscall.SysProcAttr{
			Setpgid:    true,
			Foreground: true,
			Ctty:       ctty,
		},
	})
	if startErr != nil {
		return execLaunchFailure(streams, spec.argv[0], startErr)
	}

	supervisor := newExecSupervisor(process, scan, nil)
	ticker := time.NewTicker(execPollInterval)
	defer ticker.Stop()
	for {
		select {
		case sig := <-cancelSignals:
			supervisor.beginCancel(execSignalValue(sig))
		default:
		}
		if code, done := supervisor.settle(); done {
			return code
		}
		<-ticker.C
	}
}

// execControllingTerminal returns the parent-side descriptor of a terminal
// among the payload's stdio. stdin is not necessarily one: an exec without an
// attached keyboard still carries the engine's pty on stdout.
func execControllingTerminal(devices []*os.File) (int, bool) {
	for _, device := range devices {
		fd := int(device.Fd())
		var termios syscall.Termios
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TCGETS, uintptr(unsafe.Pointer(&termios))); errno != 0 {
			continue
		}
		var foreground int32
		if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCGPGRP, uintptr(unsafe.Pointer(&foreground))); errno != 0 {
			continue
		}
		return fd, true
	}
	return 0, false
}
