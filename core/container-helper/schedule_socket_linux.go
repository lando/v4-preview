package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"syscall"
	"time"
)

// Manual-run frames on <state>/sock: 1 type byte, a 4-byte big-endian payload
// length, then the JSON payload. The client launches the job; the scheduler
// only admits it and records its result.
type scheduleFrameKind byte

const (
	scheduleFrameRequest  scheduleFrameKind = 1 // client: {"version":1,"job":name}
	scheduleFrameWaiting  scheduleFrameKind = 2 // server: {"since"} while a skip job is busy
	scheduleFrameGo       scheduleFrameKind = 3 // server: what a timed run would get
	scheduleFrameResult   scheduleFrameKind = 4 // client: the settled run
	scheduleFrameAck      scheduleFrameKind = 5 // server: empty, after the record is written
	scheduleFrameRejected scheduleFrameKind = 6 // server: {"code","message"}
)

const (
	scheduleFrameMaxPayload = 1 << 20
	scheduleProtocolVersion = 1
	scheduleMaxConnections  = 32
	scheduleMaxWaiters      = 16
)

var errScheduleFrameTooLarge = errors.New("frame payload exceeds 1 MiB")

type scheduleFrame struct {
	kind    scheduleFrameKind
	payload []byte
}

type scheduleRequestPayload struct {
	Version int    `json:"version"`
	Job     string `json:"job"`
}

type scheduleWaitingPayload struct {
	Since string `json:"since"`
}

type scheduleGoPayload struct {
	RunID     string   `json:"runId"`
	StartedAt string   `json:"startedAt"`
	Env       []string `json:"env"`
	Cwd       string   `json:"cwd"`
	Umask     int      `json:"umask"`
}

type scheduleResultPayload struct {
	ExitCode int            `json:"exitCode"`
	Signal   *int           `json:"signal,omitempty"`
	Output   scheduleOutput `json:"output"`
}

type scheduleRejectCode string

const (
	scheduleRejectUnknownJob     scheduleRejectCode = "unknown-job"
	scheduleRejectStopping       scheduleRejectCode = "stopping"
	scheduleRejectBusy           scheduleRejectCode = "busy"
	scheduleRejectInvalidRequest scheduleRejectCode = "invalid-request"
)

type scheduleRejectedPayload struct {
	Code    scheduleRejectCode `json:"code"`
	Message string             `json:"message"`
}

func newScheduleFrame(kind scheduleFrameKind, payload any) (scheduleFrame, error) {
	if payload == nil {
		return scheduleFrame{kind: kind}, nil
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return scheduleFrame{}, err
	}
	if len(data) > scheduleFrameMaxPayload {
		return scheduleFrame{}, errScheduleFrameTooLarge
	}
	return scheduleFrame{kind: kind, payload: data}, nil
}

// writeScheduleFrame sends the whole frame in one write.
func writeScheduleFrame(w io.Writer, frame scheduleFrame) error {
	buffer := make([]byte, 5, 5+len(frame.payload))
	buffer[0] = byte(frame.kind)
	binary.BigEndian.PutUint32(buffer[1:], uint32(len(frame.payload)))
	_, err := w.Write(append(buffer, frame.payload...))
	return err
}

func readScheduleFrame(r io.Reader) (scheduleFrame, error) {
	var header [5]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return scheduleFrame{}, err
	}
	size := binary.BigEndian.Uint32(header[1:])
	if size > scheduleFrameMaxPayload {
		return scheduleFrame{}, errScheduleFrameTooLarge
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		return scheduleFrame{}, err
	}
	return scheduleFrame{kind: scheduleFrameKind(header[0]), payload: payload}, nil
}

func decodeScheduleFrame(frame scheduleFrame, kind scheduleFrameKind, target any) error {
	if frame.kind != kind {
		return fmt.Errorf("unexpected frame type %d", frame.kind)
	}
	return decodeScheduleJSON(frame.payload, target)
}

// decodeScheduleJSON decodes exactly one JSON value into target, refusing
// unknown keys and trailing data.
func decodeScheduleJSON(data []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("unexpected data after the JSON value")
	}
	return nil
}

// scheduleSocketPeerAllowed admits peers running as the scheduler's user or root.
func scheduleSocketPeerAllowed(conn *net.UnixConn) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	var cred *syscall.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil || credErr != nil {
		return false
	}
	return cred.Uid == uint32(os.Geteuid()) || cred.Uid == 0
}

type scheduleConnPhase int

const (
	scheduleConnAwaitingRequest scheduleConnPhase = iota
	scheduleConnWaiting
	scheduleConnHolding
	// scheduleConnRecorded: the holder's result is recorded; only ACK remains.
	scheduleConnRecorded
	scheduleConnFinished
)

// scheduleConn is one manual-run connection, owned by the scheduler's loop.
// A reader goroutine turns frames into events; a writer goroutine sends what
// the loop queues on out and closes the connection when out is closed.
type scheduleConn struct {
	conn  *net.UnixConn
	out   chan scheduleFrame
	phase scheduleConnPhase
	job   *scheduleJobState
	entry scheduleRunEntry
	began time.Time
}

func startScheduleConn(conn *net.UnixConn, events chan<- scheduleEvent) *scheduleConn {
	c := &scheduleConn{conn: conn, out: make(chan scheduleFrame, 4)}
	go func() {
		for frame := range c.out {
			if writeScheduleFrame(conn, frame) != nil {
				break
			}
		}
		conn.Close()
		for range c.out {
		}
	}()
	go func() {
		for {
			frame, err := readScheduleFrame(conn)
			if err != nil {
				events <- scheduleConnClosed{c}
				return
			}
			events <- scheduleConnFrame{c, frame}
		}
	}()
	return c
}

// send queues a frame; the loop never blocks on a peer.
func (c *scheduleConn) send(kind scheduleFrameKind, payload any) {
	frame, err := newScheduleFrame(kind, payload)
	if err != nil {
		c.finish()
		return
	}
	c.queue(frame)
}

// queue reports whether the frame was queued, finishing the connection when
// it was not. A connection is sent at most three frames, so the queue only
// fills for a broken peer.
func (c *scheduleConn) queue(frame scheduleFrame) bool {
	if c.phase == scheduleConnFinished {
		return false
	}
	select {
	case c.out <- frame:
		return true
	default:
		c.finish()
		return false
	}
}

func (c *scheduleConn) finish() {
	if c.phase == scheduleConnFinished {
		return
	}
	c.phase = scheduleConnFinished
	close(c.out)
}
