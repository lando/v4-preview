package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// PPid in proc stat is the parent TGID. Unlike task/children, stat is
// available without CONFIG_PROC_CHILDREN and does not omit live children
// during concurrent exits. No Wait4 occurs between discovery and signalling.
func execStatParent(data string, expectedPID int) (int, error) {
	left, right := strings.IndexByte(data, '('), strings.LastIndexByte(data, ')')
	if left < 1 || right <= left {
		return 0, errors.New("invalid-proc-stat")
	}
	pid, err := strconv.Atoi(strings.TrimSpace(data[:left]))
	if err != nil || pid != expectedPID {
		return 0, errors.New("invalid-proc-pid")
	}
	fields := strings.Fields(data[right+1:])
	if len(fields) < 2 || len(fields[0]) != 1 {
		return 0, errors.New("invalid-proc-stat")
	}
	parent, err := strconv.Atoi(fields[1])
	if err != nil || parent < 0 {
		return 0, errors.New("invalid-proc-parent")
	}
	return parent, nil
}

func execProcNamespaceStatus(data string, selfPID int) error {
	found := false
	for _, line := range strings.Split(data, "\n") {
		name, value, ok := strings.Cut(line, ":")
		if !ok || name != "NStgid" {
			continue
		}
		if found {
			return errors.New("ambiguous-proc-namespace")
		}
		found = true
		fields := strings.Fields(value)
		if len(fields) != 1 {
			return errors.New("ancestor-proc-namespace")
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 0 || pid != selfPID {
			return errors.New("invalid-proc-namespace")
		}
	}
	if !found {
		return errors.New("unsupported-proc-namespace")
	}
	return nil
}

// The supervisor pairs the start time with the PID to distinguish PID reuse.
func execStatStart(data string) (uint64, error) {
	right := strings.LastIndexByte(data, ')')
	if right < 1 {
		return 0, errors.New("invalid-proc-stat")
	}
	fields := strings.Fields(data[right+1:])
	if len(fields) < 20 {
		return 0, errors.New("invalid-proc-stat")
	}
	start, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil {
		return 0, errors.New("invalid-proc-start")
	}
	return start, nil
}

func execStatusCatches(data string, sig syscall.Signal) (bool, error) {
	if sig < 1 || sig > 64 {
		return false, nil
	}
	for _, line := range strings.Split(data, "\n") {
		name, value, ok := strings.Cut(line, ":")
		if !ok || name != "SigCgt" {
			continue
		}
		mask, err := strconv.ParseUint(strings.TrimSpace(value), 16, 64)
		if err != nil {
			return false, errors.New("invalid-proc-sigcgt")
		}
		return mask&(1<<(uint(sig)-1)) != 0, nil
	}
	return false, errors.New("missing-proc-sigcgt")
}

func execProcessCatches(procRoot string, pid int, sig syscall.Signal) (bool, error) {
	data, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "status"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return execStatusCatches(string(data), sig)
}

func execProcessExe(procRoot string, pid int) (string, error) {
	target, err := os.Readlink(filepath.Join(procRoot, strconv.Itoa(pid), "exe"))
	if err != nil {
		return "", err
	}
	if target == "" {
		return "", errors.New("empty-proc-exe")
	}
	return target, nil
}

type execProcessRecord struct {
	pid    int
	parent int
	start  uint64
}

func execDescendants() ([]int, error) {
	return execDescendantsAt("/proc", os.Getpid())
}

func execDescendantsAt(procRoot string, selfPID int) ([]int, error) {
	records, err := execProcessRecordsAt(procRoot, selfPID)
	if err != nil {
		return nil, err
	}
	pids := make([]int, len(records))
	for index, record := range records {
		pids[index] = record.pid
	}
	return pids, nil
}

func execProcessRecords() ([]execProcessRecord, error) {
	return execProcessRecordsAt("/proc", os.Getpid())
}

func execProcessRecordsAt(procRoot string, selfPID int) ([]execProcessRecord, error) {
	// NStgid starts at the procfs mount's PID namespace. Multiple values
	// identify an ancestor mount even when numeric self PIDs coincide.
	status, err := os.ReadFile(filepath.Join(procRoot, "self", "status"))
	if err != nil {
		return nil, err
	}
	if err = execProcNamespaceStatus(string(status), selfPID); err != nil {
		return nil, err
	}
	// /proc may belong to an ancestor PID namespace. Prove its self identity
	// before interpreting any numeric PPid as an owned process identifier.
	self, err := os.ReadFile(filepath.Join(procRoot, "self", "stat"))
	if err != nil {
		return nil, err
	}
	if _, err = execStatParent(string(self), selfPID); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil, err
	}
	children := make(map[int][]execProcessRecord)
	foundSelf := false
	for _, entry := range entries {
		pid, e := strconv.Atoi(entry.Name())
		if e != nil || pid <= 0 {
			continue
		}
		// A process that exits during the walk is simply no longer ours; the
		// namespace and self checks above are what prove this /proc is usable.
		b, e := os.ReadFile(filepath.Join(procRoot, entry.Name(), "stat"))
		if e != nil {
			continue
		}
		parent, e := execStatParent(string(b), pid)
		if e != nil {
			continue
		}
		start, e := execStatStart(string(b))
		if e != nil {
			continue
		}
		if pid == selfPID {
			foundSelf = true
		}
		children[parent] = append(children[parent], execProcessRecord{pid: pid, parent: parent, start: start})
	}
	if !foundSelf {
		return nil, errors.New("proc-unavailable")
	}
	owned := []execProcessRecord{{pid: selfPID}}
	for i := 0; i < len(owned); i++ {
		owned = append(owned, children[owned[i].pid]...)
	}
	return owned[1:], nil
}

func execSignalTree(sig syscall.Signal, delivered map[int]syscall.Signal, scan func() ([]int, error)) error {
	children, err := scan()
	if err != nil {
		return err
	}
	current := make(map[int]bool, len(children))
	for _, pid := range children {
		current[pid] = true
	}
	for pid := range delivered {
		if !current[pid] {
			delete(delivered, pid)
		}
	}
	for _, pid := range children {
		if delivered[pid] == sig {
			continue
		}
		if e := syscall.Kill(pid, sig); e != nil && e != syscall.ESRCH {
			return e
		}
		delivered[pid] = sig
	}
	return nil
}

func execStatusCode(status syscall.WaitStatus) int {
	if status.Signaled() {
		return 128 + int(status.Signal())
	}
	return status.ExitStatus()
}
