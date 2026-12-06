package main

import (
	"fmt"
	"os"
	"syscall"
	"time"
)

const (
	serviceRunTick = 10 * time.Millisecond
	// Uninterruptible I/O can outlive SIGKILL.
	serviceRunKillGrace = 2 * time.Second
)

// A natural exit also opens a stop window for surviving descendants.
func (run *serviceRun) beginCleaning(now time.Time) {
	if run.cleaning {
		return
	}
	run.cleaning = true
	run.stopAt = now
	run.ticker = time.NewTicker(serviceRunTick)
}

func (run *serviceRun) useFallback() {
	if run.fallback {
		return
	}
	run.fallback = true
	fmt.Fprintln(run.streams.stderr, "lando: process supervision cannot read /proc; stopping through the process group.")
}

func (run *serviceRun) handleSignal(sig syscall.Signal) {
	if sig != run.options.stopSignal {
		run.signalDirect(sig)
		return
	}
	if run.stopRequested {
		return
	}
	run.stopRequested = true
	run.beginCleaning(time.Now())
	run.signalDirect(sig)
}

func (run *serviceRun) signalDirect(sig syscall.Signal) {
	if run.directDone {
		return
	}
	_ = syscall.Kill(run.direct, sig)
}

func (run *serviceRun) catchesStopSignal(pid int) bool {
	catches, err := run.probes.catches(pid, run.options.stopSignal)
	return err == nil && catches
}

func (run *serviceRun) signalOnce(pid int, start uint64, sig syscall.Signal) {
	key := serviceProcessKey{pid: pid, start: start}
	if _, ok := run.delivered[key]; ok {
		return
	}
	if err := syscall.Kill(pid, sig); err == nil || err == syscall.ESRCH {
		run.delivered[key] = struct{}{}
	}
}

func (run *serviceRun) step(now time.Time) (int, bool) {
	if !run.cleaning {
		return 0, false
	}
	if run.killed && now.Sub(run.killAt) >= serviceRunKillGrace {
		return run.exitStatus(), true
	}
	elapsed := now.Sub(run.stopAt)
	if run.fallback {
		return run.stepFallback(now, elapsed)
	}
	records, err := run.probes.scan()
	if err != nil {
		run.useFallback()
		return run.stepFallback(now, elapsed)
	}
	self := os.Getpid()
	for _, record := range records {
		if record.pid == run.direct || record.parent != self {
			continue
		}
		run.signalOnce(record.pid, record.start, run.options.stopSignal)
	}
	// The engine's PID 1 kill is the outer bound; use the full grace period.
	grace := run.options.stopTimeout
	if !run.descended && elapsed >= grace-grace/4 {
		catches := make(map[int]bool, len(records))
		executables := make(map[int]string, len(records))
		for _, record := range records {
			catches[record.pid] = run.catchesStopSignal(record.pid)
			if exe, err := run.probes.exe(record.pid); err == nil {
				executables[record.pid] = exe
			}
		}
		for _, record := range records {
			if record.pid == run.direct {
				continue
			}
			// Leave default-disposition workers to their parent until the deadline.
			if !catches[record.pid] {
				continue
			}
			if catches[record.parent] {
				// Spare likely worker copies, including when executable identity is unknown.
				parentExe, parentKnown := executables[record.parent]
				ownExe, ownKnown := executables[record.pid]
				if !parentKnown || !ownKnown || parentExe == ownExe {
					continue
				}
			}
			run.signalOnce(record.pid, record.start, run.options.stopSignal)
		}
		run.descended = true
	}
	if elapsed >= grace {
		run.killRemaining(now, records)
	}
	return 0, false
}

func (run *serviceRun) killRemaining(now time.Time, records []execProcessRecord) {
	if !run.directDone {
		_ = syscall.Kill(run.direct, syscall.SIGKILL)
	}
	for _, record := range records {
		_ = syscall.Kill(record.pid, syscall.SIGKILL)
	}
	if !run.killed {
		run.killed = true
		run.killAt = now
	}
}

// Without /proc the process group is the fallback; separate sessions may survive.
func (run *serviceRun) stepFallback(now time.Time, elapsed time.Duration) (int, bool) {
	if !run.directDone {
		if elapsed < run.options.stopTimeout {
			return 0, false
		}
		_ = syscall.Kill(-run.direct, syscall.SIGKILL)
		run.killed = true
		run.killAt = now
		return run.exitStatus(), true
	}
	if !run.groupSignals {
		_ = syscall.Kill(-run.direct, run.options.stopSignal)
		run.groupSignals = true
	}
	if elapsed >= run.options.stopTimeout {
		_ = syscall.Kill(-run.direct, syscall.SIGKILL)
		run.killed = true
		run.killAt = now
		return run.exitStatus(), true
	}
	return 0, false
}
