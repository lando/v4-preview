package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

const (
	scheduleDialBudget = 2 * time.Second
	scheduleAckBudget  = 5 * time.Second
)

type scheduleFrameRead struct {
	frame scheduleFrame
	err   error
}

// runScheduleRun is `lando schedule:run`'s process, supervised by exec-run.
// The scheduler admits the run; this client launches the job with what GO
// carries, reports the result, and exits with the job's code.
func runScheduleRun(args []string, streams helperIO) int {
	options, err := parseScheduleRunArgs(args)
	if err != nil {
		fmt.Fprintln(streams.stderr, "lando: usage: "+scheduleRunUsage)
		return 64
	}
	// Caught, never ignored, so the job does not inherit an ignored INT or TERM.
	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signals)
	broken := make(chan os.Signal, 1)
	signal.Notify(broken, syscall.SIGPIPE)
	defer signal.Stop(broken)
	cannot := func(cause string) int {
		fmt.Fprintf(streams.stderr, "lando: cannot run scheduled job %s: %s.\n", options.job, cause)
		return 125
	}

	conn, code := dialScheduleSocket(filepath.Join(options.state, scheduleSocketFile), signals)
	if conn == nil {
		if code != 0 {
			return code
		}
		return cannot("the scheduler is not reachable; check that the schedule sidecar is running")
	}
	defer conn.Close()
	frames := make(chan scheduleFrameRead, 4)
	go func() {
		for {
			frame, err := readScheduleFrame(conn)
			frames <- scheduleFrameRead{frame, err}
			if err != nil {
				return
			}
		}
	}()
	request, err := newScheduleFrame(scheduleFrameRequest, scheduleRequestPayload{Version: scheduleProtocolVersion, Job: options.job})
	if err == nil {
		err = writeScheduleFrame(conn, request)
	}
	if err != nil {
		return cannot("the scheduler closed the connection")
	}

	var admitted scheduleGoPayload
	for admitted.RunID == "" {
		select {
		case received := <-signals:
			return 128 + int(received.(syscall.Signal))
		case read := <-frames:
			if read.err != nil {
				return cannot("the scheduler closed the connection")
			}
			switch read.frame.kind {
			case scheduleFrameWaiting:
				var waiting scheduleWaitingPayload
				if decodeScheduleFrame(read.frame, scheduleFrameWaiting, &waiting) != nil {
					return cannot("the scheduler sent an invalid reply")
				}
				fmt.Fprintf(streams.stderr, "lando: waiting for scheduled job %s: the run that started at %s is still in progress.\n", options.job, waiting.Since)
			case scheduleFrameRejected:
				var rejected scheduleRejectedPayload
				if decodeScheduleFrame(read.frame, scheduleFrameRejected, &rejected) != nil {
					return cannot("the scheduler sent an invalid reply")
				}
				return cannot(rejected.Message)
			case scheduleFrameGo:
				if decodeScheduleFrame(read.frame, scheduleFrameGo, &admitted) != nil || admitted.RunID == "" {
					return cannot("the scheduler sent an invalid reply")
				}
			default:
				return cannot("the scheduler sent an invalid reply")
			}
		}
	}

	result := runAdmittedScheduleJob(options.argv, admitted, streams, signals)
	frame, err := newScheduleFrame(scheduleFrameResult, result)
	if err == nil {
		err = writeScheduleFrame(conn, frame)
	}
	if err == nil {
		err = awaitScheduleAck(frames)
	}
	if err != nil {
		fmt.Fprintf(streams.stderr, "lando: scheduled job %s ran, but its result was not recorded: %v.\n", options.job, err)
	}
	return result.ExitCode
}

// dialScheduleSocket retries while the scheduler is starting. It returns a nil
// connection and 128 plus the signal when one arrives first, or 0 when the
// budget runs out.
func dialScheduleSocket(path string, signals <-chan os.Signal) (*net.UnixConn, int) {
	deadline := time.Now().Add(scheduleDialBudget)
	for {
		conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
		if err == nil {
			return conn, 0
		}
		if time.Now().After(deadline) || !(errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)) {
			return nil, 0
		}
		select {
		case received := <-signals:
			return nil, 128 + int(received.(syscall.Signal))
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// runAdmittedScheduleJob launches the job and waits for it to settle. INT
// and TERM no longer end the client: exec-run signals the whole tree, the
// job ends, and its result is still reported.
func runAdmittedScheduleJob(argv []string, admitted scheduleGoPayload, streams helperIO, signals <-chan os.Signal) scheduleResultPayload {
	stdout, stderr := &scheduleTail{}, &scheduleTail{}
	child, err := startScheduleChild(argv, scheduleLaunch{env: admitted.Env, cwd: admitted.Cwd, umask: admitted.Umask})
	if err != nil {
		code := execLaunchFailure(helperIO{stderr: io.MultiWriter(stderr, streams.stderr)}, argv[0], err)
		return scheduleResultPayload{ExitCode: code, Output: scheduleOutputOf(stdout, stderr)}
	}
	relayed := make(chan struct{}, 2)
	go func() { relayScheduleStream(child.stdout, streams.stdout, stdout); relayed <- struct{}{} }()
	go func() { relayScheduleStream(child.stderr, streams.stderr, stderr); relayed <- struct{}{} }()
	type exit struct {
		state *os.ProcessState
		err   error
	}
	waited := make(chan exit, 1)
	go func() {
		state, err := child.process.Wait()
		waited <- exit{state, err}
	}()
	var exited exit
	for exited.state == nil && exited.err == nil {
		select {
		case <-signals:
		case exited = <-waited:
		}
	}
	if exited.err != nil {
		return scheduleResultPayload{ExitCode: 125, Output: scheduleOutputOf(stdout, stderr)}
	}
	status, _ := exited.state.Sys().(syscall.WaitStatus)
	grace := time.NewTimer(scheduleSettleGrace)
	defer grace.Stop()
	for open := 2; open > 0; {
		select {
		case <-relayed:
			open--
		case <-grace.C:
			open = 0
		}
	}
	result := scheduleResultPayload{ExitCode: execStatusCode(status), Output: scheduleOutputOf(stdout, stderr)}
	if status.Signaled() {
		number := int(status.Signal())
		result.Signal = &number
	}
	return result
}

func awaitScheduleAck(frames <-chan scheduleFrameRead) error {
	select {
	case read := <-frames:
		if read.err != nil {
			return errors.New("the scheduler closed the connection")
		}
		if read.frame.kind != scheduleFrameAck {
			return errors.New("the scheduler sent an invalid reply")
		}
		return nil
	case <-time.After(scheduleAckBudget):
		return errors.New("the scheduler did not answer")
	}
}
