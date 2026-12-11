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
// The payload's status becomes final when it is joined (sealed), so a request
// that arrives afterwards can only abandon the helper's own channels to it.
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
	sealed       bool
}

// newExecSupervisor wraps a launched payload. onCancel abandons the helper's
// own channels to the payload when cancellation begins.
func newExecSupervisor(process *os.Process, scan func() ([]int, error), onCancel func()) *execSupervisor {
	return &execSupervisor{
		process:   process,
		mainPID:   process.Pid,
		scan:      scan,
		onCancel:  onCancel,
		delivered: make(map[int]syscall.Signal),
	}
}

// beginCancel forwards a cancellation request to the owned tree and makes
// exitCode report 128+signal. Once the payload is joined its status is final,
// so a request that arrives afterwards only abandons the helper's own channels
// to it: it neither signals the tree nor rewrites the payload's status.
func (s *execSupervisor) beginCancel(sig syscall.Signal) {
	if s.cancelling {
		return
	}
	if !s.sealed {
		s.cancelling, s.cancelAt, s.cancelSignal = true, time.Now(), sig
	}
	s.onCancel()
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

// settle reaps what it can and reports whether the payload is joined and the
// helper may finish; exitCode then reports the status to use, which is final
// from that point on. Natural payload completion leaves intentionally
// backgrounded descendants running; cancellation joins the whole owned tree
// first.
func (s *execSupervisor) settle() bool {
	if !s.joined() {
		return false
	}
	s.process.Release()
	s.sealed = true
	return true
}

// joined reaps what it can and reports whether the payload is joined, and when
// it was cancelled, whether the whole owned descendant tree is gone with it.
func (s *execSupervisor) joined() bool {
	if s.reap() {
		return true
	}
	if s.mainReaped && !s.cancelling {
		return true
	}
	if s.cancelling {
		s.signalRound(time.Now())
		return s.reap()
	}
	return false
}

func (s *execSupervisor) exitCode() int {
	if s.cancelling {
		return 128 + int(s.cancelSignal)
	}
	return s.code
}
