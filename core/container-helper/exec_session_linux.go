package main

import (
	"os"
	"syscall"
	"time"
)

const (
	execControlRead = 32 * 1024
	execPendingMax  = 1024 * 1024
)

// execSession drives one supervised payload: the host's framed control
// channel, the payload's input, and — for a terminal exec — the helper-owned
// pty in both directions. Every descriptor is nonblocking and every queue is
// bounded, so a stalled host stream or a stalled terminal never delays
// cancellation, hangup detection, or reaping.
type execSession struct {
	tty         bool
	supervisor  *execSupervisor
	controlFD   int
	controlOpen bool
	parser      execFrameParser
	readBuf     []byte
	input       []byte
	inputFD     int
	stdin       *os.File // piped: the payload's stdin write end
	stdinEOF    bool     // piped: logical EOF seen
	keyboard    bool     // tty: DATA is keyboard input until logical EOF
	master      *os.File // tty: the helper-owned pty master
	masterFD    int
	masterDone  bool
	stdoutFD    int
	output      []byte
}

// newExecPipedSession supervises a payload whose stdio are the engine's pipes:
// DATA becomes the payload's stdin and the payload writes to inherited output.
// It also owns the nonblocking mode of both channels, so File.Fd must not be
// called on them again afterwards: that call restores blocking mode.
func newExecPipedSession(controlFD int, stdin *os.File) (*execSession, bool) {
	inputFD := int(stdin.Fd())
	if syscall.SetNonblock(controlFD, true) != nil || syscall.SetNonblock(inputFD, true) != nil {
		return nil, false
	}
	return &execSession{
		controlFD:   controlFD,
		controlOpen: true,
		readBuf:     make([]byte, execControlRead),
		inputFD:     inputFD,
		stdin:       stdin,
	}, true
}

// newExecTTYSession supervises a payload on a helper-owned pty: DATA is
// keyboard input to the master, and master output becomes helper stdout.
func newExecTTYSession(controlFD int, master *os.File, stdoutFD int) (*execSession, bool) {
	masterFD := int(master.Fd())
	if syscall.SetNonblock(controlFD, true) != nil ||
		syscall.SetNonblock(masterFD, true) != nil ||
		syscall.SetNonblock(stdoutFD, true) != nil {
		return nil, false
	}
	return &execSession{
		tty:         true,
		controlFD:   controlFD,
		controlOpen: true,
		readBuf:     make([]byte, execControlRead),
		inputFD:     masterFD,
		keyboard:    true,
		master:      master,
		masterFD:    masterFD,
		stdoutFD:    stdoutFD,
	}, true
}

// run supervises until the payload is joined, then returns the helper status.
func (s *execSession) run(cancelSignals <-chan os.Signal) int {
	for {
		select {
		case sig := <-cancelSignals:
			s.supervisor.beginCancel(execSignalValue(sig))
		default:
		}
		progressed := s.pump()
		if s.supervisor.settle() {
			if s.tty {
				s.drainTail()
			}
			return s.supervisor.exitCode()
		}
		if !progressed {
			s.waitReady()
		}
	}
}

// pump moves every descriptor as far as it goes without blocking, and reports
// whether anything moved so the loop only waits when the channels are idle.
func (s *execSession) pump() bool {
	progressed := s.readControl()
	if s.writeInput() {
		progressed = true
	}
	if s.tty {
		if _, moved := s.readMaster(); moved {
			progressed = true
		}
		if s.flushOutput() {
			progressed = true
		}
	}
	return progressed
}

// waitReady sleeps until one of the channels this session is waiting on can
// make progress. The bounded timeout keeps the reaper responsive.
func (s *execSession) waitReady() {
	fds := make([]execPollFD, 0, 4)
	if s.controlOpen {
		var events int16
		if s.inputRoom() {
			events = execPollIn
		}
		fds = append(fds, execPollFD{fd: int32(s.controlFD), events: events})
	}
	if len(s.input) > 0 {
		fds = append(fds, execPollFD{fd: int32(s.inputFD), events: execPollOut})
	}
	if s.tty && !s.masterDone && s.outputRoom() {
		fds = append(fds, execPollFD{fd: int32(s.masterFD), events: execPollIn})
	}
	if s.tty && len(s.output) > 0 {
		fds = append(fds, execPollFD{fd: int32(s.stdoutFD), events: execPollOut})
	}
	if err := execPoll(fds, execPollInterval); err != nil {
		time.Sleep(execPollInterval)
	}
}

// readControl consumes framed control data and reports whether any arrived.
func (s *execSession) readControl() bool {
	if !s.controlOpen {
		return false
	}
	// A dead host must be noticed even while DATA is stalled, so HUP is
	// observed without consuming buffered frames.
	if hungup, err := execControlHungup(s.controlFD); hungup || err != nil {
		s.supervisor.beginCancel(s.hangupSignal())
		return false
	}
	moved := false
	for reads := 0; reads < 8 && s.controlOpen && s.inputRoom(); reads++ {
		n, err := syscall.Read(s.controlFD, s.readBuf)
		if n > 0 {
			moved = true
			if s.parser.Feed(s.readBuf[:n]) != nil {
				s.protocolError()
				break
			}
			for {
				frame, frameErr := s.parser.Next()
				if frameErr == errExecFrameIncomplete {
					break
				}
				if frameErr != nil {
					s.protocolError()
					break
				}
				s.handleFrame(frame)
				if s.supervisor.cancelling {
					break
				}
			}
			continue
		}
		if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK || err == syscall.EINTR {
			break
		}
		// Raw control EOF or a hard read error: the host is gone.
		s.supervisor.beginCancel(s.hangupSignal())
		break
	}
	return moved
}

func (s *execSession) handleFrame(frame execFrame) {
	switch frame.Type {
	case execFrameData:
		if s.tty {
			if s.keyboard {
				s.input = append(s.input, frame.Payload...)
			}
		} else if s.stdin != nil {
			s.input = append(s.input, frame.Payload...)
		}
	case execFrameEOF:
		// A piped payload sees EOF once queued DATA drains. A terminal has no
		// EOF: the keyboard is detached and the master stays open for RESIZE
		// and SIGNAL.
		if s.tty {
			s.keyboard = false
		} else {
			s.stdinEOF = true
		}
	case execFrameSignal:
		if sig, _ := execFrameSignalValue(frame.Payload); sig == execSignalInterrupt {
			s.supervisor.beginCancel(syscall.SIGINT)
		} else {
			s.supervisor.beginCancel(syscall.SIGTERM)
		}
	case execFrameResize:
		if !s.tty {
			s.protocolError()
			return
		}
		cols, rows := execFrameResizeValue(frame.Payload)
		if execSetWinsize(s.masterFD, cols, rows) != nil {
			s.protocolError()
		}
	}
}

// writeInput drains queued DATA into the payload's stdin or the pty master.
func (s *execSession) writeInput() bool {
	moved := false
	for len(s.input) > 0 && s.inputFD >= 0 {
		n, err := syscall.Write(s.inputFD, s.input)
		if n > 0 {
			s.input = s.input[n:]
			moved = true
		}
		if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK || err == syscall.EINTR {
			break
		}
		if err != nil {
			// Nothing can consume the queue any more: the payload closed its
			// stdin or the terminal hung up.
			s.input = s.input[:0]
			if s.tty {
				s.keyboard = false
			} else {
				s.closeStdin()
			}
			break
		}
		if n == 0 {
			break
		}
	}
	if !s.tty && s.stdinEOF && s.stdin != nil && len(s.input) == 0 {
		s.closeStdin()
	}
	return moved
}

func (s *execSession) inputRoom() bool {
	return len(s.input) <= execPendingMax-execFrameMaxData-execControlRead
}

// cancel abandons the helper's own channels to the payload when cancellation
// begins: a piped payload's stdin closes so it sees EOF, while a terminal
// payload keeps its terminal for the final drain.
func (s *execSession) cancel() {
	s.controlOpen = false
	if s.tty {
		s.keyboard = false
		s.input = s.input[:0]
		return
	}
	s.closeStdin()
}

func (s *execSession) closeStdin() {
	if s.stdin == nil {
		return
	}
	s.stdin.Close()
	s.stdin = nil
	s.inputFD = -1
	s.input = s.input[:0]
}

// hangupSignal is what losing the control channel means: a piped payload lost
// its host (SIGTERM); a terminal payload lost its terminal (SIGHUP).
func (s *execSession) hangupSignal() syscall.Signal {
	if s.tty {
		return syscall.SIGHUP
	}
	return syscall.SIGTERM
}

// protocolError abandons the run when the control stream is unusable, exactly
// like any other malformed frame.
func (s *execSession) protocolError() {
	s.supervisor.beginCancel(syscall.SIGTERM)
}
