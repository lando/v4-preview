package main

import (
	"os"
	"os/signal"
	"syscall"
	"time"
)

func serviceRunCatchable(sig syscall.Signal) bool {
	return sig > 0 && sig != syscall.SIGKILL && sig != syscall.SIGSTOP
}

type serviceProcessKey struct {
	pid   int
	start uint64
}

type serviceRun struct {
	options   serviceRunOptions
	streams   helperIO
	probes    serviceRunProbes
	direct    int
	delivered map[serviceProcessKey]struct{}

	directDone   bool
	directStatus syscall.WaitStatus
	natural      bool

	stopRequested bool
	cleaning      bool
	stopAt        time.Time
	descended     bool
	fallback      bool
	groupSignals  bool
	killed        bool
	killAt        time.Time
	lastStatus    syscall.WaitStatus
	ticker        *time.Ticker
}

type serviceRunProbes struct {
	scan    func() ([]execProcessRecord, error)
	catches func(pid int, sig syscall.Signal) (bool, error)
	exe     func(pid int) (string, error)
}

func defaultServiceRunProbes() serviceRunProbes {
	return serviceRunProbes{
		scan: execProcessRecords,
		catches: func(pid int, sig syscall.Signal) (bool, error) {
			return execProcessCatches("/proc", pid, sig)
		},
		exe: func(pid int) (string, error) { return execProcessExe("/proc", pid) },
	}
}

func superviseServiceRun(options serviceRunOptions, streams helperIO, probes serviceRunProbes) int {
	// PR_SET_CHILD_SUBREAPER: an adopted orphan remains ours to reap and signal.
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 36, 1, 0, 0, 0, 0)
	if errno != 0 {
		return 125
	}
	// Queue signals before launch so a stop can't race child startup.
	signals := make(chan os.Signal, 32)
	notified := []os.Signal{
		syscall.SIGCHLD,
		syscall.SIGHUP,
		syscall.SIGINT,
		syscall.SIGQUIT,
		syscall.SIGTERM,
		syscall.SIGUSR1,
		syscall.SIGUSR2,
		syscall.SIGWINCH,
	}
	if serviceRunCatchable(options.stopSignal) {
		notified = append(notified, options.stopSignal)
	}
	signal.Notify(signals, notified...)
	defer signal.Stop(signals)

	run := &serviceRun{
		options:   options,
		streams:   streams,
		probes:    probes,
		delivered: map[serviceProcessKey]struct{}{},
	}
	defer func() {
		if run.ticker != nil {
			run.ticker.Stop()
		}
	}()
	if _, err := probes.scan(); err != nil {
		run.useFallback()
	}

	path, lookErr := execLookPath(options.argv[0], os.Getenv("PATH"))
	if lookErr != nil {
		return execLaunchFailure(streams, options.argv[0], lookErr)
	}
	process, startErr := os.StartProcess(path, options.argv, &os.ProcAttr{
		Env:   os.Environ(),
		Files: []*os.File{os.Stdin, os.Stdout, os.Stderr},
		Sys:   &syscall.SysProcAttr{Setpgid: true},
	})
	if startErr != nil {
		return execLaunchFailure(streams, options.argv[0], startErr)
	}
	defer process.Release()
	run.direct = process.Pid

	for {
		var tick <-chan time.Time
		if run.ticker != nil {
			tick = run.ticker.C
		}
		select {
		case received := <-signals:
			sig, ok := received.(syscall.Signal)
			if !ok {
				continue
			}
			// SIGCHLD is the wake-up for the reaper and is never forwarded.
			if sig != syscall.SIGCHLD {
				run.handleSignal(sig)
			}
		case <-tick:
		}
		if code, done := run.reap(); done {
			return code
		}
		if code, done := run.step(time.Now()); done {
			return code
		}
	}
}

func (run *serviceRun) exitStatus() int {
	if run.natural {
		return execStatusCode(run.directStatus)
	}
	if run.killed {
		return 137
	}
	return execStatusCode(run.lastStatus)
}

func (run *serviceRun) reap() (int, bool) {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if err == syscall.ECHILD {
			return run.exitStatus(), true
		}
		if err != nil {
			return 125, true
		}
		if pid == 0 {
			return 0, false
		}
		run.lastStatus = status
		if pid != run.direct {
			continue
		}
		run.directDone = true
		run.directStatus = status
		if run.stopRequested || run.cleaning {
			continue
		}
		run.natural = true
		run.beginCleaning(time.Now())
	}
}
