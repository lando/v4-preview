package main

import (
	"syscall"
	"time"
	"unsafe"
)

// poll(2) event bits.
const (
	execPollIn   = 0x001
	execPollOut  = 0x004
	execPollErr  = 0x008
	execPollHup  = 0x010
	execPollNval = 0x020
)

// execPollFD mirrors struct pollfd.
type execPollFD struct {
	fd      int32
	events  int16
	revents int16
}

// execPoll waits up to timeout for readiness on fds and fills revents. An
// interrupted call reports no events, so a delivered signal never reads as
// readiness. No descriptors waits for the timeout alone.
func execPoll(fds []execPollFD, timeout time.Duration) error {
	for index := range fds {
		fds[index].revents = 0
	}
	if timeout < 0 {
		timeout = 0
	}
	if len(fds) == 0 {
		time.Sleep(timeout)
		return nil
	}
	timespec := syscall.Timespec{Sec: int64(timeout / time.Second), Nsec: int64(timeout % time.Second)}
	_, _, errno := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&fds[0])), uintptr(len(fds)), uintptr(unsafe.Pointer(&timespec)), 0, 0, 0)
	if errno == 0 || errno == syscall.EINTR {
		return nil
	}
	return errno
}

// execControlHungup observes host death without consuming buffered DATA: HUP
// and ERR are reported even when the descriptor is not read.
func execControlHungup(fd int) (bool, error) {
	fds := []execPollFD{{fd: int32(fd)}}
	if err := execPoll(fds, 0); err != nil {
		return false, err
	}
	return fds[0].revents&(execPollHup|execPollErr|execPollNval) != 0, nil
}
