package main

import (
	"os"
	"syscall"
	"time"
)

const (
	execCancelGrace  = 500 * time.Millisecond
	execPollInterval = 10 * time.Millisecond
)

// PR_SET_CHILD_SUBREAPER: adopted double-fork/setsid children remain ours.
func execBecomeSubreaper() bool {
	_, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, 36, 1, 0, 0, 0, 0)
	return errno == 0
}

// signal.Notify reports the registered constants back as syscall.Signal, so the
// assertion returns the one signal the helper asked for.
func execSignalValue(sig os.Signal) syscall.Signal {
	return sig.(syscall.Signal)
}

// execSupervisor owns the cancellation and reaping state machine both exec
// modes share: forward the requested signal to the owned descendant tree,
// escalate to SIGKILL after the grace period, reap the payload and every
// adopted descendant, and report 128+signal once cancellation was requested.
type execSupervisor struct {
	process      *os.Process
	mainPID      int
	scan         func() ([]int, error)
	onCancel     func()
	cancelling   bool
	cancelAt     time.Time
	cancelSignal syscall.Signal
	delivered    map[int]syscall.Signal
	mainReaped   bool
	code         int
}

// newExecSupervisor wraps a launched payload. onCancel, when set, abandons the
// helper's own channels to the payload; the terminal mode has none.
func newExecSupervisor(process *os.Process, scan func() ([]int, error), onCancel func()) *execSupervisor {
	return &execSupervisor{
		process:   process,
		mainPID:   process.Pid,
		scan:      scan,
		onCancel:  onCancel,
		delivered: make(map[int]syscall.Signal),
	}
}

func (s *execSupervisor) beginCancel(sig syscall.Signal) {
	if s.cancelling {
		return
	}
	s.cancelling, s.cancelAt, s.cancelSignal = true, time.Now(), sig
	if s.onCancel != nil {
		s.onCancel()
	}
}

func (s *execSupervisor) reap() (done bool) {
	for {
		var status syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &status, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if err == syscall.ECHILD {
			return s.mainReaped
		}
		if err != nil || pid == 0 {
			return false
		}
		delete(s.delivered, pid)
		if pid == s.mainPID {
			s.mainReaped = true
			if !s.cancelling {
				s.code = execStatusCode(status)
				return true
			}
		}
	}
}

func (s *execSupervisor) signalRound(now time.Time) {
	sig := s.cancelSignal
	if now.Sub(s.cancelAt) >= execCancelGrace {
		sig = syscall.SIGKILL
	}
	if err := execSignalTree(sig, s.delivered, s.scan); err != nil {
		return
	}
}

// settle reaps what it can and returns the helper's exit status once the
// payload is joined. Natural payload completion returns its real status
// immediately and leaves intentionally backgrounded descendants running;
// cancellation joins the whole owned tree first.
func (s *execSupervisor) settle() (int, bool) {
	if s.reap() {
		s.process.Release()
		return s.exitCode(), true
	}
	if s.mainReaped && !s.cancelling {
		s.process.Release()
		return s.code, true
	}
	if s.cancelling {
		s.signalRound(time.Now())
		if s.reap() {
			s.process.Release()
			return s.exitCode(), true
		}
	}
	return 0, false
}

func (s *execSupervisor) exitCode() int {
	if s.cancelling {
		return 128 + int(s.cancelSignal)
	}
	return s.code
}
