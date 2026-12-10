package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// The host reads <state>/status.json with a container copy-out, so keep these
// names and the record shape stable (plugins/schedule/src/status-record.ts).
const (
	scheduleRecordVersion = 1
	scheduleRecordFile    = "status.json"
)

type scheduleTrigger string

const (
	scheduleTriggerTimer  scheduleTrigger = "timer"
	scheduleTriggerManual scheduleTrigger = "manual"
)

type scheduleOutcome string

const (
	scheduleOutcomeSucceeded   scheduleOutcome = "succeeded"
	scheduleOutcomeFailed      scheduleOutcome = "failed"
	scheduleOutcomeSignalled   scheduleOutcome = "signalled"
	scheduleOutcomeInterrupted scheduleOutcome = "interrupted"
)

type scheduleRunEntry struct {
	RunID     string          `json:"runId"`
	Trigger   scheduleTrigger `json:"trigger"`
	StartedAt string          `json:"startedAt"`
}

type scheduleOutput struct {
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	StdoutTruncated bool   `json:"stdoutTruncated"`
	StderrTruncated bool   `json:"stderrTruncated"`
}

// scheduleResult is a settled run. An interrupted run has no finishedAt,
// exitCode, or output; a signalled one has exitCode 128 plus its signal.
type scheduleResult struct {
	RunID      string          `json:"runId"`
	Trigger    scheduleTrigger `json:"trigger"`
	StartedAt  string          `json:"startedAt"`
	FinishedAt string          `json:"finishedAt,omitempty"`
	Outcome    scheduleOutcome `json:"outcome"`
	ExitCode   *int            `json:"exitCode,omitempty"`
	Signal     *int            `json:"signal,omitempty"`
	Output     *scheduleOutput `json:"output,omitempty"`
}

type scheduleSkips struct {
	Count  int64  `json:"count"`
	LastAt string `json:"lastAt"`
}

type scheduleJobRecord struct {
	NextRun    string             `json:"nextRun,omitempty"`
	Running    []scheduleRunEntry `json:"running"`
	LastResult *scheduleResult    `json:"lastResult,omitempty"`
	Skipped    *scheduleSkips     `json:"skipped,omitempty"`
}

type scheduleRecord struct {
	Version int                           `json:"version"`
	Jobs    map[string]*scheduleJobRecord `json:"jobs"`
}

func scheduleTimestamp(instant time.Time) string {
	return instant.UTC().Format(time.RFC3339)
}

func (entry scheduleRunEntry) interrupted() scheduleResult {
	return scheduleResult{RunID: entry.RunID, Trigger: entry.Trigger, StartedAt: entry.StartedAt, Outcome: scheduleOutcomeInterrupted}
}

// completed settles a run that ended with exitCode, and signal when a signal
// ended it.
func (entry scheduleRunEntry) completed(finished time.Time, exitCode int, signal *int, output scheduleOutput) scheduleResult {
	outcome := scheduleOutcomeFailed
	switch {
	case signal != nil:
		outcome = scheduleOutcomeSignalled
	case exitCode == 0:
		outcome = scheduleOutcomeSucceeded
	}
	return scheduleResult{
		RunID: entry.RunID, Trigger: entry.Trigger, StartedAt: entry.StartedAt, FinishedAt: scheduleTimestamp(finished),
		Outcome: outcome, ExitCode: &exitCode, Signal: signal, Output: &output,
	}
}

// loadScheduleRecord reads the record a previous scheduler left, keeps only
// the given jobs, and settles every run it lists as interrupted, in list
// order. A missing or unreadable record starts over: it reports runs and is
// never job input.
func loadScheduleRecord(dir string, jobs []scheduleJob) (scheduleRecord, []scheduleNamedResult) {
	stored := scheduleRecord{}
	if data, err := readScheduleFile(filepath.Join(dir, scheduleRecordFile)); err == nil {
		if json.Unmarshal(data, &stored) != nil || stored.Version != scheduleRecordVersion {
			stored = scheduleRecord{}
		}
	}
	record := scheduleRecord{Version: scheduleRecordVersion, Jobs: map[string]*scheduleJobRecord{}}
	var settled []scheduleNamedResult
	for _, job := range jobs {
		entry := &scheduleJobRecord{Running: []scheduleRunEntry{}}
		if previous := stored.Jobs[job.name]; previous != nil {
			entry.LastResult, entry.Skipped = previous.LastResult, previous.Skipped
			for _, run := range previous.Running {
				result := run.interrupted()
				entry.LastResult = &result
				settled = append(settled, scheduleNamedResult{job.name, result})
			}
		}
		record.Jobs[job.name] = entry
	}
	return record, settled
}

type scheduleNamedResult struct {
	job    string
	result scheduleResult
}

func readScheduleFile(path string) ([]byte, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New(path + " is not a regular file")
	}
	return io.ReadAll(file)
}

func (record *scheduleRecord) start(job string, entry scheduleRunEntry) {
	state := record.Jobs[job]
	state.Running = append(state.Running, entry)
}

func (record *scheduleRecord) finish(job string, result scheduleResult) {
	state := record.Jobs[job]
	running := state.Running[:0]
	for _, entry := range state.Running {
		if entry.RunID != result.RunID {
			running = append(running, entry)
		}
	}
	state.Running = running
	state.LastResult = &result
}

func (record *scheduleRecord) skip(job string, at time.Time) {
	state := record.Jobs[job]
	count := int64(1)
	if state.Skipped != nil {
		count = state.Skipped.Count + 1
	}
	state.Skipped = &scheduleSkips{Count: count, LastAt: scheduleTimestamp(at)}
}

func (record *scheduleRecord) schedule(job string, clock scheduleClock) {
	record.Jobs[job].NextRun = ""
	if clock.scheduled {
		record.Jobs[job].NextRun = scheduleTimestamp(clock.due)
	}
}

// writeScheduleRecord replaces the record through a temp file and a rename,
// so a reader copying it out sees a whole record. One scheduler writes per
// state directory (the claim lock). No fsync: a record lost to a host crash
// only loses history.
func writeScheduleRecord(dir string, record scheduleRecord) error {
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	staging := filepath.Join(dir, scheduleRecordFile+".tmp")
	fd, err := syscall.Open(staging, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_TRUNC|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return &os.PathError{Op: "open", Path: staging, Err: err}
	}
	file := os.NewFile(uintptr(fd), staging)
	_, err = file.Write(append(data, '\n'))
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(staging, filepath.Join(dir, scheduleRecordFile))
	}
	if err != nil {
		_ = os.Remove(staging)
	}
	return err
}
