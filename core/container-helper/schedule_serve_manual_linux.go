package main

import (
	"fmt"
	"time"
)

// Manual runs: the schedule-run client launches the job itself, so the
// scheduler only admits it (GO), holds its overlap slot, and records the
// RESULT the client reports.

func (s *scheduleServer) handleFrame(conn *scheduleConn, frame scheduleFrame) {
	switch conn.phase {
	case scheduleConnAwaitingRequest:
		var request scheduleRequestPayload
		if decodeScheduleFrame(frame, scheduleFrameRequest, &request) != nil || request.Version != scheduleProtocolVersion {
			s.reject(conn, scheduleRejectInvalidRequest, "the request is not valid")
			return
		}
		s.admit(conn, request.Job)
	case scheduleConnHolding:
		var result scheduleResultPayload
		if decodeScheduleFrame(frame, scheduleFrameResult, &result) != nil || !result.valid() {
			s.handleClosed(conn)
			return
		}
		s.releaseManual(conn, conn.entry.completed(time.Now(), result.ExitCode, result.Signal, result.Output.bounded()))
		if s.flush(time.Now(), true) == nil {
			conn.send(scheduleFrameAck, nil)
		}
		conn.finish()
	case scheduleConnWaiting, scheduleConnRecorded, scheduleConnFinished:
		s.handleClosed(conn)
	}
}

// handleClosed ends a connection: a waiter leaves the queue, and a holder
// that never reported a result is recorded as interrupted.
func (s *scheduleServer) handleClosed(conn *scheduleConn) {
	switch conn.phase {
	case scheduleConnWaiting:
		waiters := conn.job.waiters[:0]
		for _, waiter := range conn.job.waiters {
			if waiter != conn {
				waiters = append(waiters, waiter)
			}
		}
		conn.job.waiters = waiters
	case scheduleConnHolding:
		s.releaseManual(conn, conn.entry.interrupted())
	case scheduleConnAwaitingRequest, scheduleConnRecorded, scheduleConnFinished:
	}
	conn.finish()
	delete(s.conns, conn)
}

func (s *scheduleServer) admit(conn *scheduleConn, name string) {
	state := s.byName[name]
	switch {
	case s.stopping:
		s.reject(conn, scheduleRejectStopping, "the scheduler is stopping")
	case state == nil:
		s.reject(conn, scheduleRejectUnknownJob, fmt.Sprintf("the running scheduler has no job named %s", name))
	case scheduleOccurrenceFor(state.job.overlap, state.holders > 0) == scheduleOccurrenceFire:
		s.grant(conn, state)
	case len(state.waiters) >= scheduleMaxWaiters:
		s.reject(conn, scheduleRejectBusy, fmt.Sprintf("%d runs of scheduled job %s are already waiting", scheduleMaxWaiters, name))
	default:
		conn.phase, conn.job = scheduleConnWaiting, state
		state.waiters = append(state.waiters, conn)
		conn.send(scheduleFrameWaiting, scheduleWaitingPayload{Since: s.busySince(state)})
	}
}

// grant starts a manual run only once its GO is queued, so a GO that cannot
// be built or queued leaves the job's slot and record untouched.
func (s *scheduleServer) grant(conn *scheduleConn, state *scheduleJobState) {
	now := time.Now()
	entry := scheduleRunEntry{RunID: newScheduleRunID(), Trigger: scheduleTriggerManual, StartedAt: scheduleTimestamp(now)}
	frame, err := newScheduleFrame(scheduleFrameGo, scheduleGoPayload{
		RunID: entry.RunID, StartedAt: entry.StartedAt,
		Env: s.launch.env, Cwd: s.launch.cwd, Umask: s.launch.umask,
	})
	if err != nil {
		s.reject(conn, scheduleRejectInvalidRequest, fmt.Sprintf(
			"the environment of scheduled job %s is too large to hand to a manual run (%v); shrink the service's environment", state.job.name, err))
		return
	}
	if !conn.queue(frame) {
		return
	}
	conn.phase, conn.job, conn.began, conn.entry = scheduleConnHolding, state, now, entry
	state.holders++
	s.record.start(state.job.name, entry)
	s.dirty = true
	fmt.Fprintf(s.streams.stderr, "lando: started scheduled job %s (%s, run %s).\n", state.job.name, entry.Trigger, entry.RunID[:8])
}

// releaseManual records a holder's result and frees its slot; the caller
// finishes the connection.
func (s *scheduleServer) releaseManual(conn *scheduleConn, result scheduleResult) {
	conn.job.holders--
	s.complete(conn.job, result, conn.began)
	conn.phase = scheduleConnRecorded
	if !s.stopping {
		s.admitWaiters(conn.job)
	}
}

// admitWaiters hands GO to waiters first in, first out while the job is free.
func (s *scheduleServer) admitWaiters(state *scheduleJobState) {
	for len(state.waiters) > 0 && scheduleOccurrenceFor(state.job.overlap, state.holders > 0) == scheduleOccurrenceFire {
		next := state.waiters[0]
		state.waiters = state.waiters[1:]
		s.grant(next, state)
	}
}

func (s *scheduleServer) reject(conn *scheduleConn, code scheduleRejectCode, message string) {
	conn.send(scheduleFrameRejected, scheduleRejectedPayload{Code: code, Message: message})
	conn.finish()
}

func (result scheduleResultPayload) valid() bool {
	return result.ExitCode >= 0 && result.ExitCode <= 255 && (result.Signal == nil || (*result.Signal >= 1 && *result.Signal <= 64))
}

// bounded keeps a client's tails within what a timed run would keep.
func (output scheduleOutput) bounded() scheduleOutput {
	if excess := len(output.Stdout) - scheduleTailBytes; excess > 0 {
		output.Stdout, output.StdoutTruncated = output.Stdout[excess:], true
	}
	if excess := len(output.Stderr) - scheduleTailBytes; excess > 0 {
		output.Stderr, output.StderrTruncated = output.Stderr[excess:], true
	}
	return output
}
