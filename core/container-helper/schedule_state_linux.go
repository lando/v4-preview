package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
)

// <state> lives under the sidecar's /tmp, which sidecars and apps may share
// through an inherited mount. The host derives a distinct directory per
// sidecar; the claim lock keeps a second scheduler out of one anyway.
const (
	scheduleClaimFile  = "claim"
	scheduleSocketFile = "sock"
)

var errScheduleStateBusy = errors.New("another scheduler is using it")

// claimScheduleState creates the state directory, proves it is a real
// directory this user owns, and takes the exclusive claim lock for the
// scheduler's lifetime. Nothing in the directory is touched before the lock
// is held. The claim descriptor is close-on-exec, so jobs never hold it.
func claimScheduleState(dir string) (*os.File, error) {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	switch {
	case info.Mode()&os.ModeSymlink != 0:
		return nil, fmt.Errorf("%s is a symbolic link", dir)
	case !info.IsDir():
		return nil, fmt.Errorf("%s is not a directory", dir)
	case !ok || stat.Uid != uint32(os.Geteuid()):
		return nil, fmt.Errorf("%s belongs to another user", dir)
	}
	path := filepath.Join(dir, scheduleClaimFile)
	fd, err := syscall.Open(path, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	claim := os.NewFile(uintptr(fd), path)
	for {
		err = syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB)
		if err != syscall.EINTR {
			break
		}
	}
	if err != nil {
		claim.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, fmt.Errorf("%s: %w", dir, errScheduleStateBusy)
		}
		return nil, &os.PathError{Op: "lock", Path: path, Err: err}
	}
	return claim, nil
}

// listenScheduleSocket replaces a socket a previous scheduler left and
// listens with mode 0600; peers are also checked by uid on accept. Closing
// the listener unlinks the socket.
func listenScheduleSocket(dir string) (*net.UnixListener, error) {
	path := filepath.Join(dir, scheduleSocketFile)
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	previous := syscall.Umask(0o177)
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	syscall.Umask(previous)
	return listener, err
}
