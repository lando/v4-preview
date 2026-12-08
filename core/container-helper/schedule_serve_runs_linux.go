package main

import (
	"fmt"
	"io"
	"os"
	"syscall"
	"time"
)

// scheduleTimedRun is a run the scheduler started: its direct child, which
// only the scheduler's Wait4 loop reaps, and the relays of its two pipes.
type scheduleTimedRun struct {
	job         *scheduleJobState
	entry       scheduleRunEntry
	began       time.Time
	process     *os.Process
	reaped      bool
	status      syscall.WaitStatus
	reapedAt    time.Time
	openStreams int
	stdout      *scheduleTail
	stderr      *scheduleTail
}

// tick fires or skips each due job once and retains its next due time.
func (s *scheduleServer) tick(now time.Time) {
	for _, state := range s.jobs {
		if !state.clock.advance(state.job.timing, now) {
			continue
		}
		switch scheduleOccurrenceFor(state.job.overlap, state.holders > 0) {
		case scheduleOccurrenceFire:
			s.fire(state, now)
		case scheduleOccurrenceSkip:
			s.record.skip(state.job.name, now)
			fmt.Fprintf(s.streams.stderr, "lando: skipped scheduled job %s: the run that started at %s is still in progress.\n",
				state.job.name, s.busySince(state))
		}
		s.schedule(state)
	}
}

func (s *scheduleServer) schedule(state *scheduleJobState) {
	s.record.schedule(state.job.name, state.clock)
	s.dirty = true
	if !state.clock.scheduled {
		fmt.Fprintf(s.streams.stderr, "lando: scheduled job %s has no future run in %s.\n", state.job.name, s.zone)
	}
}

func (s *scheduleServer) busySince(state *scheduleJobState) string {
	if running := s.record.Jobs[state.job.name].Running; len(running) > 0 {
		return running[0].StartedAt
	}
	return ""
}

func (s *scheduleServer) fire(state *scheduleJobState, now time.Time) {
	entry := scheduleRunEntry{RunID: newScheduleRunID(), Trigger: scheduleTriggerTimer, StartedAt: scheduleTimestamp(now)}
	s.record.start(state.job.name, entry)
	fmt.Fprintf(s.streams.stderr, "lando: started scheduled job %s (%s, run %s).\n", state.job.name, entry.Trigger, entry.RunID[:8])
	child, err := startScheduleChild(state.job.argv, s.launch)
	if err != nil {
		stderr := &scheduleTail{}
		code := execLaunchFailure(helperIO{stderr: io.MultiWriter(stderr, s.streams.stderr)}, state.job.argv[0], err)
		s.complete(state, entry.completed(time.Now(), code, nil, scheduleOutputOf(&scheduleTail{}, stderr)), now)
		return
	}
	run := &scheduleTimedRun{job: state, entry: entry, began: now, process: child.process, openStreams: 2,
		stdout: &scheduleTail{}, stderr: &scheduleTail{}}
	s.runs[child.process.Pid] = run
	state.holders++
	go func() {
		relayScheduleStream(child.stdout, s.streams.stdout, run.stdout)
		s.events <- scheduleStreamClosed{run}
	}()
	go func() {
		relayScheduleStream(child.stderr, s.streams.stderr, run.stderr)
		s.events <- scheduleStreamClosed{run}
	}()
}

// reap is the scheduler's only wait: it collects every exited child,
// including adopted orphans, and marks the timed runs among them.
func (s *scheduleServer) reap(now time.Time) error {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		switch {
		case err == syscall.EINTR:
			continue
		case err == syscall.ECHILD || (err == nil && pid == 0):
			return nil
		case err != nil:
			return err
		}
		if run := s.runs[pid]; run != nil && !run.reaped {
			run.reaped, run.status, run.reapedAt = true, status, now
			run.process.Release()
		}
	}
}

// settle records each reaped run once both its pipes reached end-of-file,
// or scheduleSettleGrace after the reap.
func (s *scheduleServer) settle(now time.Time) {
	for pid, run := range s.runs {
		if !run.reaped || (run.openStreams > 0 && now.Sub(run.reapedAt) < scheduleSettleGrace) {
			continue
		}
		delete(s.runs, pid)
		var signal *int
		if run.status.Signaled() {
			number := int(run.status.Signal())
			signal = &number
		}
		result := run.entry.completed(now, execStatusCode(run.status), signal, scheduleOutputOf(run.stdout, run.stderr))
		run.job.holders--
		s.complete(run.job, result, run.began)
		s.admitWaiters(run.job)
	}
}

func (s *scheduleServer) complete(state *scheduleJobState, result scheduleResult, began time.Time) {
	s.record.finish(state.job.name, result)
	s.dirty = true
	s.logResult(state.job.name, result, time.Since(began))
}

func (s *scheduleServer) logResult(job string, result scheduleResult, took time.Duration) {
	run := result.RunID
	if len(run) > 8 {
		run = run[:8]
	}
	took = took.Round(time.Millisecond)
	switch result.Outcome {
	case scheduleOutcomeSucceeded:
		fmt.Fprintf(s.streams.stderr, "lando: scheduled job %s succeeded (run %s, %s).\n", job, run, took)
	case scheduleOutcomeFailed:
		fmt.Fprintf(s.streams.stderr, "lando: scheduled job %s failed with exit code %d (run %s, %s).\n", job, *result.ExitCode, run, took)
	case scheduleOutcomeSignalled:
		fmt.Fprintf(s.streams.stderr, "lando: scheduled job %s ended on signal %d (run %s, %s).\n", job, *result.Signal, run, took)
	case scheduleOutcomeInterrupted:
		fmt.Fprintf(s.streams.stderr, "lando: scheduled job %s was interrupted (run %s).\n", job, run)
	}
}
