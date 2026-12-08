package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func scheduleTestJobs(names ...string) []scheduleJob {
	jobs := make([]scheduleJob, len(names))
	for index, name := range names {
		jobs[index] = scheduleJob{name: name, overlap: scheduleOverlapSkip, argv: []string{"true"}}
	}
	return jobs
}

func TestScheduleRecordLoadKeepsTableJobsAndSettlesRunsAsInterrupted(t *testing.T) {
	dir := t.TempDir()
	stored := `{"version":1,"jobs":{
		"kept":{"nextRun":"2026-01-01T00:00:00Z","running":[
			{"runId":"aa","trigger":"timer","startedAt":"2026-01-01T00:00:00Z"},
			{"runId":"bb","trigger":"manual","startedAt":"2026-01-01T00:00:05Z"}],
			"skipped":{"count":4,"lastAt":"2026-01-01T00:00:03Z"}},
		"dropped":{"running":[{"runId":"cc","trigger":"timer","startedAt":"2026-01-01T00:00:00Z"}]}}}`
	if err := os.WriteFile(filepath.Join(dir, scheduleRecordFile), []byte(stored), 0o600); err != nil {
		t.Fatal(err)
	}
	record, settled := loadScheduleRecord(dir, scheduleTestJobs("kept", "new"))
	if len(record.Jobs) != 2 || record.Jobs["dropped"] != nil || record.Jobs["new"] == nil {
		t.Fatalf("jobs=%v", record.Jobs)
	}
	kept := record.Jobs["kept"]
	if len(kept.Running) != 0 || kept.NextRun != "" || kept.Skipped == nil || kept.Skipped.Count != 4 {
		t.Fatalf("kept=%+v", kept)
	}
	want := scheduleResult{RunID: "bb", Trigger: scheduleTriggerManual, StartedAt: "2026-01-01T00:00:05Z", Outcome: scheduleOutcomeInterrupted}
	if kept.LastResult == nil || *kept.LastResult != want {
		t.Fatalf("lastResult=%+v", kept.LastResult)
	}
	if len(settled) != 2 || settled[0].result.RunID != "aa" || settled[1].result.RunID != "bb" {
		t.Fatalf("settled=%+v", settled)
	}
}

func TestScheduleRecordUnreadableRecordStartsOver(t *testing.T) {
	for _, stored := range []string{"{", `{"version":2,"jobs":{"a":{"running":[]}}}`} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, scheduleRecordFile), []byte(stored), 0o600); err != nil {
			t.Fatal(err)
		}
		record, settled := loadScheduleRecord(dir, scheduleTestJobs("a"))
		if job := record.Jobs["a"]; len(settled) != 0 || job.LastResult != nil || job.Running == nil {
			t.Fatalf("%s: record=%+v", stored, job)
		}
	}
}

func TestScheduleRecordWriteReplacesAPrivateWholeRecord(t *testing.T) {
	dir := t.TempDir()
	record, _ := loadScheduleRecord(dir, scheduleTestJobs("due", "never"))
	timing := scheduleTiming{zone: time.UTC}
	timing.cron, _ = parseScheduleCron("0 0 0 * * *")
	record.schedule("due", newScheduleClock(timing, time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)))
	record.schedule("never", scheduleClock{})
	entry := scheduleRunEntry{RunID: "r1", Trigger: scheduleTriggerTimer, StartedAt: "2026-05-01T12:00:00Z"}
	record.start("due", entry)
	signal := 15
	record.finish("due", entry.completed(time.Date(2026, 5, 1, 12, 0, 1, 0, time.UTC), 143, &signal, scheduleOutput{Stderr: "bye"}))
	if err := writeScheduleRecord(dir, record); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, scheduleRecordFile))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("info=%v err=%v", info, err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("leftover files: %v", entries)
	}
	data, _ := os.ReadFile(filepath.Join(dir, scheduleRecordFile))
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	jobs := decoded["jobs"].(map[string]any)
	due, never := jobs["due"].(map[string]any), jobs["never"].(map[string]any)
	if due["nextRun"] != "2026-05-02T00:00:00Z" || never["nextRun"] != nil {
		t.Fatalf("nextRun: due=%v never=%v", due["nextRun"], never["nextRun"])
	}
	last := due["lastResult"].(map[string]any)
	if last["outcome"] != "signalled" || last["exitCode"] != 143.0 || last["signal"] != 15.0 || len(due["running"].([]any)) != 0 {
		t.Fatalf("lastResult=%v running=%v", last, due["running"])
	}
}
