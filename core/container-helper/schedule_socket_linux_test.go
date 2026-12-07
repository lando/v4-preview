package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"path/filepath"
	"testing"
	"time"
)

func TestScheduleSocketFramesRoundTripAndAreBounded(t *testing.T) {
	var wire bytes.Buffer
	frame, err := newScheduleFrame(scheduleFrameRequest, scheduleRequestPayload{Version: 1, Job: "a"})
	if err != nil {
		t.Fatal(err)
	}
	if err := writeScheduleFrame(&wire, frame); err != nil {
		t.Fatal(err)
	}
	if got := wire.Bytes(); got[0] != byte(scheduleFrameRequest) || binary.BigEndian.Uint32(got[1:5]) != uint32(len(got)-5) {
		t.Fatalf("wire=%q", got)
	}
	read, err := readScheduleFrame(&wire)
	var request scheduleRequestPayload
	if err != nil || decodeScheduleFrame(read, scheduleFrameRequest, &request) != nil || request.Job != "a" {
		t.Fatalf("read=%+v err=%v", read, err)
	}
	oversized := []byte{byte(scheduleFrameResult), 0, 0x10, 0, 1}
	if _, err := readScheduleFrame(bytes.NewReader(oversized)); !errors.Is(err, errScheduleFrameTooLarge) {
		t.Fatalf("oversized err=%v", err)
	}
	if _, err := readScheduleFrame(bytes.NewReader([]byte{byte(scheduleFrameAck), 0, 0, 0, 3, 'x'})); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated err=%v", err)
	}
	strict := scheduleFrame{kind: scheduleFrameRequest, payload: []byte(`{"version":1,"job":"a","run":"rm -rf /"}`)}
	if decodeScheduleFrame(strict, scheduleFrameRequest, &request) == nil {
		t.Fatal("accepted an unknown request key")
	}
}

type scheduleRawClient struct {
	t    *testing.T
	conn net.Conn
}

func dialScheduleRaw(t *testing.T, f *scheduleFixture) *scheduleRawClient {
	t.Helper()
	conn, err := net.Dial("unix", filepath.Join(f.state, scheduleSocketFile))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return &scheduleRawClient{t, conn}
}

func (c *scheduleRawClient) request(job string, version int) {
	c.t.Helper()
	frame, err := newScheduleFrame(scheduleFrameRequest, scheduleRequestPayload{Version: version, Job: job})
	if err == nil {
		err = writeScheduleFrame(c.conn, frame)
	}
	if err != nil {
		c.t.Fatal(err)
	}
}

func (c *scheduleRawClient) next() (scheduleFrame, error) {
	c.t.Helper()
	if err := c.conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		c.t.Fatal(err)
	}
	return readScheduleFrame(c.conn)
}

func (c *scheduleRawClient) expect(kind scheduleFrameKind) scheduleFrame {
	c.t.Helper()
	frame, err := c.next()
	if err != nil || frame.kind != kind {
		c.t.Fatalf("frame=%d %q err=%v, want %d", frame.kind, frame.payload, err, kind)
	}
	return frame
}

func TestScheduleSocketRejectsAnInvalidRequestAndExtraWaiters(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	invalid := dialScheduleRaw(t, f)
	invalid.request("job", 2)
	var rejected scheduleRejectedPayload
	if decodeScheduleFrame(invalid.expect(scheduleFrameRejected), scheduleFrameRejected, &rejected) != nil || rejected.Code != scheduleRejectInvalidRequest {
		t.Fatalf("rejected=%+v", rejected)
	}
	holder := dialScheduleRaw(t, f)
	holder.request("job", scheduleProtocolVersion)
	holder.expect(scheduleFrameGo)
	for range scheduleMaxWaiters {
		waiter := dialScheduleRaw(t, f)
		waiter.request("job", scheduleProtocolVersion)
		waiter.expect(scheduleFrameWaiting)
	}
	extra := dialScheduleRaw(t, f)
	extra.request("job", scheduleProtocolVersion)
	if decodeScheduleFrame(extra.expect(scheduleFrameRejected), scheduleFrameRejected, &rejected) != nil || rejected.Code != scheduleRejectBusy {
		t.Fatalf("rejected=%+v", rejected)
	}
}

func TestScheduleSocketClosesConnectionsPastTheLimit(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "allow", "true"))
	for range scheduleMaxConnections {
		dialScheduleRaw(t, f)
	}
	extra := dialScheduleRaw(t, f)
	if _, err := extra.next(); !errors.Is(err, io.EOF) {
		t.Fatalf("connection past the limit: err=%v", err)
	}
}
