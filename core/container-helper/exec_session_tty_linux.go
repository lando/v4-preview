package main

import (
	"os"
	"syscall"
	"time"
)

const (
	execOutputMax = 1024 * 1024
	// Output a background process produces after the payload's own output has
	// been consumed is bounded: it may hold the slave open forever, so the
	// drain continues only while that output keeps arriving, up to this window
	// and byte count, and then the caller closes the master (a hangup for the
	// holder). The payload's own output is not bounded: it is delivered in
	// full, however slowly the host reads it.
	execTailDrainWindow = 100 * time.Millisecond
	execTailDrainMax    = 1024 * 1024
)

// readMaster moves terminal output into the bounded output queue and reports
// how much it took. It stops reading while the host is not accepting output,
// which is what backpressures the payload.
func (s *execSession) readMaster() int {
	total := 0
	for s.master != nil && !s.masterDone && s.outputRoom() {
		n, err := syscall.Read(s.masterFD, s.readBuf)
		if n > 0 {
			s.output = append(s.output, s.readBuf[:n]...)
			total += n
			continue
		}
		if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK || err == syscall.EINTR {
			break
		}
		// EIO means every slave descriptor is closed, which says nothing about
		// the payload still running. Any other outcome means no more output.
		s.masterDone = true
		break
	}
	return total
}

// flushOutput writes queued terminal output to the helper's stdout.
func (s *execSession) flushOutput() bool {
	moved := false
	for len(s.output) > 0 {
		n, err := syscall.Write(s.stdoutFD, s.output)
		if n > 0 {
			s.output = s.output[n:]
			moved = true
		}
		if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK || err == syscall.EINTR {
			break
		}
		if err != nil {
			// The engine's stream is gone: nobody can read the terminal any
			// more, so stop buffering it.
			s.output = s.output[:0]
			s.masterDone = true
			break
		}
		if n == 0 {
			break
		}
	}
	return moved
}

// drainTail delivers the terminal output the payload produced before it was
// joined. Everything already queued and everything readable up to the first
// EAGAIN/EIO is delivered in full, waiting for a slow host without a deadline:
// those bytes are the command's own output, and abandoning them would lose it
// while the command still reports success. Only output that arrives afterwards
// can come from a background process that still holds the slave open, so that
// part is bounded by execTailDrainWindow and execTailDrainMax. Either phase
// stops at once when the host is gone (control hangup or raw EOF), when a
// cancellation request arrives, or when the helper's own stdout fails. The
// payload's status is final by then, so those events end the drain without
// rewriting it and without signalling the tree a natural completion left
// running.
func (s *execSession) drainTail(cancelSignals <-chan os.Signal) {
	// The payload is gone: keystrokes cannot reach it any more, and only a
	// hangup or a cancellation still matters on the control channel.
	s.input = s.input[:0]
	s.keyboard = false

	deadline := time.Now().Add(execTailDrainWindow)
	// A run that was already cancelled is tearing down, so its remaining
	// output is bounded from the start instead of waiting on a host that
	// stopped reading.
	startedCancelling := s.supervisor.cancelling
	holder := startedCancelling
	read := 0
	for {
		select {
		case sig := <-cancelSignals:
			s.supervisor.beginCancel(execSignalValue(sig))
		default:
		}
		if s.controlOpen {
			s.readControl()
		}
		if !startedCancelling && (s.supervisor.cancelling || !s.controlOpen) {
			return
		}
		if len(s.output) > 0 {
			s.flushOutput()
			if len(s.output) > 0 {
				if holder && time.Now().After(deadline) {
					return
				}
				// The loop re-checks the control channel after every tick.
				s.waitStdout(execPollInterval)
			}
			continue
		}
		if s.masterDone || (holder && (read >= execTailDrainMax || time.Now().After(deadline))) {
			return
		}
		if n := s.readMaster(); n > 0 {
			if holder {
				read += n
			}
			continue
		}
		// The payload's own output is consumed; anything more can only come
		// from a process that still holds the slave.
		holder = true
		if !s.waitMaster(execPollInterval) {
			return
		}
	}
}

func (s *execSession) waitMaster(timeout time.Duration) bool {
	fds := []execPollFD{{fd: int32(s.masterFD), events: execPollIn}}
	if execPoll(fds, timeout) != nil {
		return false
	}
	return fds[0].revents&(execPollIn|execPollHup|execPollErr) != 0
}

func (s *execSession) waitStdout(timeout time.Duration) bool {
	fds := []execPollFD{{fd: int32(s.stdoutFD), events: execPollOut}}
	if execPoll(fds, timeout) != nil {
		return false
	}
	return fds[0].revents&execPollOut != 0
}

func (s *execSession) outputRoom() bool {
	return len(s.output) <= execOutputMax
}
