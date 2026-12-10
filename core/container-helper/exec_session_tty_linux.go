package main

import (
	"syscall"
	"time"
)

const (
	execOutputMax = 1024 * 1024
	// The tail drain reads what the terminal already buffered when the payload
	// was joined. A background process may keep the slave open and keep writing,
	// so the drain is bounded by both a window and a byte count instead of
	// waiting for the master's end of file.
	execTailDrainWindow = 100 * time.Millisecond
	execTailDrainMax    = 1024 * 1024
)

// readMaster moves terminal output into the bounded output queue. It stops
// reading while the host is not accepting output, which is what backpressures
// the payload.
func (s *execSession) readMaster() (int, bool) {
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
	return total, total > 0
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

// drainTail delivers the terminal output buffered when the payload was joined.
// The payload's own output is already in the pty buffer, so everything already
// read is flushed first, then the master is read until it is empty. A
// background process may hold the slave open, so the drain never waits for end
// of file: it continues only while output keeps arriving within one poll tick,
// and stops at execTailDrainWindow or execTailDrainMax, after which the caller
// closes the master (a hangup for whatever still holds the slave).
func (s *execSession) drainTail() {
	deadline := time.Now().Add(execTailDrainWindow)
	read := 0
	for {
		if len(s.output) > 0 {
			s.flushOutput()
			if len(s.output) > 0 {
				// The host is not accepting output; deliver nothing more.
				if !s.waitStdout(time.Until(deadline)) {
					return
				}
				continue
			}
		}
		if s.masterDone || read >= execTailDrainMax {
			return
		}
		if n, _ := s.readMaster(); n > 0 {
			read += n
			continue
		}
		if time.Now().After(deadline) || !s.waitMaster(execPollInterval) {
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
