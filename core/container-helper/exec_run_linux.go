package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

func runExecRun(args []string, streams helperIO) int {
	return runExecRunWithScan(args, streams, execDescendants)
}

func runExecRunWithScan(args []string, streams helperIO, scan func() ([]int, error)) int {
	spec, ok := parseExecSupervisorArgs(args)
	if !ok {
		return 64
	}
	if spec.tty {
		return runExecTTY(spec, streams, scan)
	}
	return runExecPiped(spec, streams, scan)
}

// runExecPiped supervises a payload whose stdio are the engine's pipes. Stdin
// arrives as framed control data and output is inherited unchanged.
func runExecPiped(spec execSupervisorArgs, streams helperIO, scan func() ([]int, error)) int {
	if spec.umaskSet {
		applyExecUmask(spec.umask)
	}
	outFile, outOK := streams.stdout.(*os.File)
	errFile, errOK := streams.stderr.(*os.File)
	inFile, inOK := streams.stdin.(*os.File)
	if !outOK || !errOK || !inOK {
		return 125
	}
	if !execBecomeSubreaper() {
		return 125
	}
	if _, err := scan(); err != nil {
		return 125
	}
	cancelSignals := make(chan os.Signal, 2)
	signal.Notify(cancelSignals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(cancelSignals)

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return 125
	}

	path, lookErr := execLookPath(spec.argv[0], os.Getenv("PATH"))
	if lookErr != nil {
		stdinR.Close()
		stdinW.Close()
		return execLaunchFailure(streams, spec.argv[0], lookErr)
	}
	process, startErr := os.StartProcess(path, spec.argv, &os.ProcAttr{
		Env:   os.Environ(),
		Files: []*os.File{stdinR, outFile, errFile},
		Sys:   &syscall.SysProcAttr{Setpgid: true},
	})
	stdinR.Close()
	if startErr != nil {
		stdinW.Close()
		return execLaunchFailure(streams, spec.argv[0], startErr)
	}

	// Catch SIGPIPE only in this helper after launch; do not make children inherit SIG_IGN.
	sigpipe := make(chan os.Signal, 1)
	signal.Notify(sigpipe, syscall.SIGPIPE)
	defer signal.Stop(sigpipe)
	session, ok := newExecPipedSession(int(inFile.Fd()), stdinW)
	if !ok {
		stdinW.Close()
		process.Kill()
		process.Wait()
		return 125
	}
	session.supervisor = newExecSupervisor(process, scan, session.cancel)
	return session.run(cancelSignals)
}

// runExecTTY supervises a payload that owns a terminal the helper allocates
// itself: the payload is the session leader with the pty slave as its
// controlling terminal and foreground group, so keyboard signals and window
// changes come from the kernel's line discipline. Output flows back through
// the master to helper stdout, and the helper's own diagnostics stay on
// stderr, never inside the terminal.
func runExecTTY(spec execSupervisorArgs, streams helperIO, scan func() ([]int, error)) int {
	if spec.umaskSet {
		applyExecUmask(spec.umask)
	}
	inFile, inOK := streams.stdin.(*os.File)
	outFile, outOK := streams.stdout.(*os.File)
	errFile, errOK := streams.stderr.(*os.File)
	if !inOK || !outOK || !errOK {
		return 125
	}
	master, slave, err := execOpenPTY(spec.cols, spec.rows)
	if err != nil {
		fmt.Fprintf(errFile, "lando: exec-run --tty: cannot allocate a terminal: %v\n", err)
		return 125
	}
	defer master.Close()
	if !execBecomeSubreaper() {
		slave.Close()
		return 125
	}
	if _, err := scan(); err != nil {
		slave.Close()
		return 125
	}

	path, lookErr := execLookPath(spec.argv[0], os.Getenv("PATH"))
	if lookErr != nil {
		slave.Close()
		return execLaunchFailure(streams, spec.argv[0], lookErr)
	}
	cancelSignals := make(chan os.Signal, 3)
	signal.Notify(cancelSignals, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(cancelSignals)

	process, startErr := os.StartProcess(path, spec.argv, &os.ProcAttr{
		Env:   os.Environ(),
		Files: []*os.File{slave, slave, slave},
		Sys:   &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0},
	})
	slave.Close()
	if startErr != nil {
		return execLaunchFailure(streams, spec.argv[0], startErr)
	}

	// Catch SIGPIPE only in this helper after launch; do not make children inherit SIG_IGN.
	sigpipe := make(chan os.Signal, 1)
	signal.Notify(sigpipe, syscall.SIGPIPE)
	defer signal.Stop(sigpipe)
	session, ok := newExecTTYSession(int(inFile.Fd()), master, int(outFile.Fd()))
	if !ok {
		process.Kill()
		process.Wait()
		return 125
	}
	session.supervisor = newExecSupervisor(process, scan, session.cancel)
	return session.run(cancelSignals)
}
