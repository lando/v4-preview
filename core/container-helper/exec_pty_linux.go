package main

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

// execPTYDevice is devpts' multiplexer. Tests point it at a non-terminal to
// prove the setup-failure path; production never changes it.
var execPTYDevice = "/dev/ptmx"

// execOpenPTY allocates the terminal a supervised payload owns. The slave
// keeps the kernel's default cooked line discipline (ISIG, ICANON, ECHO,
// OPOST/ONLCR), so keyboard bytes and window changes behave as they do on a
// real terminal, and the initial size is set before the payload starts.
func execOpenPTY(cols, rows uint16) (*os.File, *os.File, error) {
	master, err := os.OpenFile(execPTYDevice, os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	slave, err := execOpenPTYSlave(master.Fd(), cols, rows)
	if err != nil {
		master.Close()
		return nil, nil, err
	}
	return master, slave, nil
}

func execOpenPTYSlave(master uintptr, cols, rows uint16) (*os.File, error) {
	var unlock int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master, syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		return nil, errno
	}
	var index uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master, syscall.TIOCGPTN, uintptr(unsafe.Pointer(&index))); errno != 0 {
		return nil, errno
	}
	slave, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", index), os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := execSetWinsize(int(master), cols, rows); err != nil {
		slave.Close()
		return nil, err
	}
	return slave, nil
}

// execWinsize mirrors struct winsize.
type execWinsize struct {
	rows, cols, xpixel, ypixel uint16
}

// execSetWinsize sets the terminal's size. The kernel delivers SIGWINCH to the
// foreground process group; the helper never synthesizes that signal.
func execSetWinsize(fd int, cols, rows uint16) error {
	size := execWinsize{rows: rows, cols: cols}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&size))); errno != 0 {
		return errno
	}
	return nil
}
