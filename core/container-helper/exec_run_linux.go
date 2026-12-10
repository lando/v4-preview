package main

import (
	"os"
	"os/signal"
	"syscall"
	"time"
)

const (
	execControlRead = 32 * 1024
	execPendingMax  = 1024 * 1024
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
// arrives as framed control data and stdout/stderr are inherited unchanged.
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
	controlFD := int(inFile.Fd())
	writeFD := int(stdinW.Fd())
	if syscall.SetNonblock(controlFD, true) != nil || syscall.SetNonblock(writeFD, true) != nil {
		process.Kill()
		process.Wait()
		stdinW.Close()
		return 125
	}
	defer stdinW.Close()

	stdinOpen := true
	closeStdin := func() {
		if stdinOpen {
			stdinOpen = false
			stdinW.Close()
		}
	}
	controlOpen := true
	supervisor := newExecSupervisor(process, scan, func() {
		closeStdin()
		controlOpen = false
	})

	// Reserve one incomplete frame and one read below the pending limit.
	// When DATA stalls, poll still observes host disconnect without consuming it.
	parser := execFrameParser{}
	readBuf := make([]byte, execControlRead)
	var pending []byte
	stdinEOF := false
	ticker := time.NewTicker(execPollInterval)
	defer ticker.Stop()

	for {
		select {
		case sig := <-cancelSignals:
			supervisor.beginCancel(execSignalValue(sig))
		default:
		}
		if controlOpen {
			if hungup, err := execControlHungup(controlFD); hungup || err != nil {
				supervisor.beginCancel(syscall.SIGTERM)
			}
			for reads := 0; reads < 8 && controlOpen && len(pending) <= execPendingMax-execFrameMaxData-execControlRead; reads++ {
				n, e := syscall.Read(controlFD, readBuf)
				if n > 0 {
					if parser.Feed(readBuf[:n]) != nil {
						supervisor.beginCancel(syscall.SIGTERM)
						break
					}
					for {
						frame, ferr := parser.Next()
						if ferr == errExecFrameIncomplete {
							break
						}
						if ferr != nil {
							supervisor.beginCancel(syscall.SIGTERM)
							break
						}
						switch frame.Type {
						case execFrameData:
							if stdinOpen {
								pending = append(pending, frame.Payload...)
							}
						case execFrameEOF:
							// Logical EOF closes child stdin after draining pending DATA;
							// control stays open for later SIGNAL frames.
							stdinEOF = true
						case execFrameSignal:
							sig, _ := execFrameSignalValue(frame.Payload)
							if sig == execSignalInterrupt {
								supervisor.beginCancel(syscall.SIGINT)
							} else {
								supervisor.beginCancel(syscall.SIGTERM)
							}
						}
						if supervisor.cancelling {
							break
						}
					}
					continue
				}
				if e == syscall.EAGAIN || e == syscall.EWOULDBLOCK || e == syscall.EINTR {
					break
				}
				// Raw control EOF or hard read error: host death/disconnect.
				supervisor.beginCancel(syscall.SIGTERM)
				break
			}
		}

		// Drain pending DATA without blocking the next control read.
		for stdinOpen && len(pending) > 0 {
			n, e := syscall.Write(writeFD, pending)
			if n > 0 {
				pending = pending[n:]
			}
			if e == syscall.EAGAIN || e == syscall.EWOULDBLOCK || e == syscall.EINTR {
				break
			}
			if e != nil {
				pending = pending[:0]
				closeStdin()
				break
			}
			if n == 0 {
				break
			}
		}
		if stdinOpen && stdinEOF && len(pending) == 0 {
			closeStdin()
		}

		if code, done := supervisor.settle(); done {
			return code
		}
		<-ticker.C
	}
}
