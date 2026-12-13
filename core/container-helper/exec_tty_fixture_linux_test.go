package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// execTestStat is the subset of /proc/<pid>/stat a terminal-mode test reads.
type execTestStat struct {
	pgrp, session, tpgid, ttyNr int
}

func execTestParseStat(t *testing.T, data string) execTestStat {
	t.Helper()
	right := strings.LastIndexByte(data, ')')
	if right < 0 {
		t.Fatalf("invalid stat: %q", data)
	}
	fields := strings.Fields(data[right+1:])
	if len(fields) < 6 {
		t.Fatalf("invalid stat: %q", data)
	}
	number := func(index int) int {
		value, err := strconv.Atoi(fields[index])
		if err != nil {
			t.Fatalf("invalid stat field %d in %q", index, data)
		}
		return value
	}
	return execTestStat{pgrp: number(2), session: number(3), ttyNr: number(4), tpgid: number(5)}
}

func execTestProcStat(t *testing.T, pid int) execTestStat {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "stat"))
	if err != nil {
		t.Fatal(err)
	}
	return execTestParseStat(t, string(data))
}

func execTestProcessID(t *testing.T, text []byte) int {
	t.Helper()
	pid, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil {
		t.Fatalf("invalid pid %q", text)
	}
	return pid
}

// execTestWaitGone waits until pid is no longer a process. A reaped child is
// removed from procfs, so this proves the helper reaped the payload (a zombie
// would still be listed).
func execTestWaitGone(t *testing.T, pid int) {
	t.Helper()
	path := filepath.Join("/proc", strconv.Itoa(pid))
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("process %d is still listed; the helper did not reap the payload", pid)
}

// execTestWaitContent waits until path holds exactly want.
func execTestWaitContent(t *testing.T, path, want string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(path); err == nil && string(data) == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	data, err := os.ReadFile(path)
	t.Fatalf("%s = %q (%v), want %q", path, data, err, want)
}
