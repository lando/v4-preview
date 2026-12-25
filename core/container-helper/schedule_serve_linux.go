package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// A run's output must reach end-of-file within this long after the run's
// process is reaped; background descendants holding the pipes keep running.
const scheduleSettleGrace = 250 * time.Millisecond

type scheduleJobState struct {
	job   scheduleJob
	clock scheduleClock
	// holders counts unsettled timed runs and manual runs holding GO.
	holders int
	waiters []*scheduleConn
}

type scheduleServer struct {
	state     string
	zone      string
	streams   helperIO
	launch    scheduleLaunch
	jobs      []*scheduleJobState
	byName    map[string]*scheduleJobState
	record    scheduleRecord
	dirty     bool
	flushedAt time.Time
	failing   bool
	runs      map[int]*scheduleTimedRun
	conns     map[*scheduleConn]bool
	events    chan scheduleEvent
	listener  *net.UnixListener
	stopping  bool
	delivered map[int]syscall.Signal
}

// scheduleEvent is what the loop's goroutines report: a closed run stream, an
// accepted connection, or a connection's frame or end.
type scheduleEvent interface{ scheduleEvent() }

type scheduleStreamClosed struct{ run *scheduleTimedRun }
type scheduleConnAccepted struct{ conn *net.UnixConn }
type scheduleConnFrame struct {
	conn  *scheduleConn
	frame scheduleFrame
}
type scheduleConnClosed struct{ conn *scheduleConn }

func (scheduleStreamClosed) scheduleEvent() {}
func (scheduleConnAccepted) scheduleEvent() {}
func (scheduleConnFrame) scheduleEvent()    {}
func (scheduleConnClosed) scheduleEvent()   {}

func scheduleStartFailure(streams helperIO, code int, err error) int {
	fmt.Fprintf(streams.stderr, "lando: scheduled jobs cannot start: %v.\n", err)
	return code
}

func runScheduleServe(args []string, streams helperIO) int {
	options, err := parseScheduleServeArgs(args)
	if err != nil {
		return scheduleStartFailure(streams, 64, err)
	}
	// Queued before anything starts, so a stop can't race startup.
	signals := make(chan os.Signal, 64)
	signal.Notify(signals, syscall.SIGCHLD, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT, syscall.SIGPIPE)
	defer signal.Stop(signals)
	umask := syscall.Umask(0)
	syscall.Umask(umask)
	// PR_SET_CHILD_SUBREAPER: orphaned job descendants stay ours to reap and stop.
	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 36, 1, 0, 0, 0, 0); errno != 0 {
		return scheduleStartFailure(streams, 125, fmt.Errorf("cannot become a child subreaper: %w", errno))
	}
	cwd, err := os.Getwd()
	if err != nil {
		return scheduleStartFailure(streams, 1, err)
	}
	claim, err := claimScheduleState(options.state)
	if err != nil {
		return scheduleStartFailure(streams, 1, err)
	}
	defer claim.Close()
	server := &scheduleServer{
		state: options.state, zone: options.zone, streams: streams,
		launch: scheduleLaunch{env: os.Environ(), cwd: cwd, umask: umask},
		byName: map[string]*scheduleJobState{}, runs: map[int]*scheduleTimedRun{},
		conns: map[*scheduleConn]bool{}, events: make(chan scheduleEvent, 64), delivered: map[int]syscall.Signal{},
	}
	record, settled := loadScheduleRecord(options.state, options.jobs)
	server.record = record
	for _, interrupted := range settled {
		server.logResult(interrupted.job, interrupted.result, 0)
	}
	now := time.Now()
	for _, job := range options.jobs {
		state := &scheduleJobState{job: job, clock: newScheduleClock(job.timing, now)}
		server.jobs = append(server.jobs, state)
		server.byName[job.name] = state
		server.schedule(state)
	}
	if err := writeScheduleRecord(options.state, server.record); err != nil {
		return scheduleStartFailure(streams, 1, err)
	}
	server.dirty, server.flushedAt = false, now
	if server.listener, err = listenScheduleSocket(options.state); err != nil {
		return scheduleStartFailure(streams, 1, err)
	}
	go server.accept()
	return server.loop(signals)
}

func (s *scheduleServer) loop(signals <-chan os.Signal) int {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case received := <-signals:
			switch received {
			case syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP, syscall.SIGQUIT:
				s.beginStop()
			}
		case event := <-s.events:
			s.handle(event)
		case <-timer.C:
		}
		now := time.Now()
		if err := s.reap(now); err != nil {
			fmt.Fprintf(s.streams.stderr, "lando: scheduled jobs stopped: %v.\n", err)
			return 125
		}
		s.settle(now)
		if s.stopping {
			_ = execSignalTree(syscall.SIGTERM, s.delivered, execDescendants)
			if len(s.runs) == 0 {
				return s.finishStop()
			}
		} else {
			s.tick(now)
		}
		_ = s.flush(now, false)
		timer.Reset(s.wakeAfter(now))
	}
}

func (s *scheduleServer) handle(event scheduleEvent) {
	switch event := event.(type) {
	case scheduleStreamClosed:
		event.run.openStreams--
	case scheduleConnAccepted:
		if len(s.conns) >= scheduleMaxConnections {
			event.conn.Close()
			return
		}
		s.conns[startScheduleConn(event.conn, s.events)] = true
	case scheduleConnFrame:
		s.handleFrame(event.conn, event.frame)
	case scheduleConnClosed:
		s.handleClosed(event.conn)
	}
}

func (s *scheduleServer) accept() {
	for {
		conn, err := s.listener.AcceptUnix()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		if !scheduleSocketPeerAllowed(conn) {
			conn.Close()
			continue
		}
		s.events <- scheduleConnAccepted{conn}
	}
}

func (s *scheduleServer) wakeAfter(now time.Time) time.Duration {
	if s.stopping {
		return 50 * time.Millisecond
	}
	wake := now.Truncate(time.Second).Add(time.Second + time.Millisecond).Sub(now)
	for _, run := range s.runs {
		if run.reaped {
			wake = min(wake, max(run.reapedAt.Add(scheduleSettleGrace).Sub(now), time.Millisecond))
		}
	}
	return wake
}

// flush writes the record at most once a second unless forced.
func (s *scheduleServer) flush(now time.Time, force bool) error {
	if !s.dirty || (!force && now.Sub(s.flushedAt) < time.Second) {
		return nil
	}
	if err := writeScheduleRecord(s.state, s.record); err != nil {
		if !s.failing {
			fmt.Fprintf(s.streams.stderr, "lando: cannot record scheduled job status: %v.\n", err)
		}
		s.failing = true
		return err
	}
	s.dirty, s.failing, s.flushedAt = false, false, now
	return nil
}

func (s *scheduleServer) beginStop() {
	if s.stopping {
		return
	}
	s.stopping = true
	for _, state := range s.jobs {
		for _, waiter := range state.waiters {
			s.reject(waiter, scheduleRejectStopping, "the scheduler is stopping")
		}
		state.waiters = nil
	}
	for pid := range s.runs {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
}

// finishStop records manual runs still holding GO as interrupted; their
// clients outlive the scheduler and keep their own exit codes.
func (s *scheduleServer) finishStop() int {
	for conn := range s.conns {
		if conn.phase == scheduleConnHolding {
			s.releaseManual(conn, conn.entry.interrupted())
		}
		conn.finish()
	}
	_ = s.flush(time.Now(), true)
	s.listener.Close()
	return 0
}

func newScheduleRunID() string {
	bytes := make([]byte, 16)
	// On Linux crypto/rand reads getrandom(2), which does not fail.
	_, _ = rand.Read(bytes)
	return hex.EncodeToString(bytes)
}
