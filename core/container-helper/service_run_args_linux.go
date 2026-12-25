package main

import (
	"fmt"
	"math"
	"strconv"
	"syscall"
	"time"
)

// Running containers use the mounted helper link. Keep this argv contract stable across versions.
const (
	serviceRunStopSignalFlag  = "--stop-signal"
	serviceRunStopTimeoutFlag = "--stop-timeout"
	serviceRunMaxSignal       = 64
	// Go's runtime owns 32 and 33 for its own use, so it never delivers them to
	// signal.Notify; accepting one would silently lose the stop.
	serviceRunReservedSignalLow  = 32
	serviceRunReservedSignalHigh = 33
	serviceRunUsage              = "service-run --stop-signal <decimal> --stop-timeout <seconds> -- <argv...>"
	// The largest whole-second timeout whose Duration stays positive.
	serviceRunMaxTimeoutSeconds = int64(math.MaxInt64 / int64(time.Second))
)

type serviceRunOptions struct {
	stopSignal  syscall.Signal
	stopTimeout time.Duration
	argv        []string
}

func parseServiceRunArgs(args []string) (serviceRunOptions, bool) {
	options := serviceRunOptions{}
	signalSet, timeoutSet := false, false
	index := 0
	for ; index < len(args) && args[index] != "--"; index += 2 {
		if index+1 >= len(args) {
			return serviceRunOptions{}, false
		}
		switch args[index] {
		case serviceRunStopSignalFlag:
			number, err := strconv.Atoi(args[index+1])
			if err != nil ||
				number < 1 ||
				number > serviceRunMaxSignal ||
				number == serviceRunReservedSignalLow ||
				number == serviceRunReservedSignalHigh ||
				// SIGCHLD wakes the reaper, and Go's runtime sends itself SIGURG to
				// preempt goroutines, so neither can also request a stop.
				number == int(syscall.SIGCHLD) ||
				number == int(syscall.SIGURG) ||
				strconv.Itoa(number) != args[index+1] ||
				signalSet {
				return serviceRunOptions{}, false
			}
			options.stopSignal = syscall.Signal(number)
			signalSet = true
		case serviceRunStopTimeoutFlag:
			seconds, err := strconv.ParseInt(args[index+1], 10, 64)
			if err != nil ||
				seconds < 0 ||
				seconds > serviceRunMaxTimeoutSeconds ||
				strconv.FormatInt(seconds, 10) != args[index+1] ||
				timeoutSet {
				return serviceRunOptions{}, false
			}
			options.stopTimeout = time.Duration(seconds) * time.Second
			timeoutSet = true
		default:
			return serviceRunOptions{}, false
		}
	}
	if !signalSet || !timeoutSet || index+1 >= len(args) {
		return serviceRunOptions{}, false
	}
	options.argv = args[index+1:]
	return options, true
}

func runServiceRun(args []string, streams helperIO) int {
	return runServiceRunWithProbes(args, streams, defaultServiceRunProbes())
}

func runServiceRunWithProbes(args []string, streams helperIO, probes serviceRunProbes) int {
	options, ok := parseServiceRunArgs(args)
	if !ok {
		fmt.Fprintln(streams.stderr, "lando: "+serviceRunUsage)
		return 64
	}
	return superviseServiceRun(options, streams, probes)
}
