package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

const parkUsage = "lando-container-helper park"

// runPark holds a parked service's container open in place of the service's
// own process. It never runs a command.
func runPark(args []string, streams helperIO) int {
	if len(args) != 0 {
		fmt.Fprintln(streams.stderr, "Usage: "+parkUsage)
		return 64
	}
	return holdParked(parkSignals())
}

// parkSignals installs the holder's dispositions. Tooling signals PID 1 of a
// running container (Xdebug sends USR1/USR2), and under native init the
// holder is an ordinary process whose default action for those is to die.
func parkSignals() <-chan os.Signal {
	signal.Ignore(syscall.SIGHUP, syscall.SIGUSR1, syscall.SIGUSR2, syscall.SIGWINCH)
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGCHLD, syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTERM)
	return signals
}

func holdParked(signals <-chan os.Signal) int {
	parkReap()
	for {
		if <-signals != syscall.SIGCHLD {
			return 0
		}
		parkReap()
	}
}

// As PID 1 without native init, the holder inherits every orphan of a process
// run in the container; nothing else would reap them.
func parkReap() {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if err != nil || pid <= 0 {
			return
		}
	}
}
