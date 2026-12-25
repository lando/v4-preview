package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

const scheduleEverySecond = "* * * * * *"

func TestScheduleServeRecordsATimedRunWithItsOutputTail(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("tick", scheduleEverySecond, "skip", `echo "out-$((1+1))"; echo err >&2; exit 3`))
	record := f.waitForRecord("a failed run", func(record scheduleRecord) bool {
		last := record.Jobs["tick"].LastResult
		return last != nil && last.Outcome == scheduleOutcomeFailed
	})
	last := record.Jobs["tick"].LastResult
	want := scheduleOutput{Stdout: "out-2\n", Stderr: "err\n"}
	if *last.ExitCode != 3 || last.Trigger != scheduleTriggerTimer || last.Output == nil || *last.Output != want || last.FinishedAt == "" {
		t.Fatalf("lastResult=%+v output=%+v", last, last.Output)
	}
	if record.Jobs["tick"].NextRun == "" {
		t.Fatal("no nextRun")
	}
	server.waitForStderr("lando: scheduled job tick failed with exit code 3 (run " + last.RunID[:8] + ", ")
	if !strings.Contains(server.stdoutText(), "out-2\n") || !strings.Contains(server.stderrText(), "lando: started scheduled job tick (timer, run ") {
		t.Fatalf("stdout=%q stderr=%q", server.stdoutText(), server.stderrText())
	}
	server.signal(syscall.SIGTERM)
	if code := server.wait(); code != 0 {
		t.Fatalf("exit=%d", code)
	}
}

func TestScheduleServeSkipsADueRunOfABusySkipJob(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("hold", scheduleEverySecond, "skip", holdScript("started", "release", 0)))
	record := f.waitForRecord("a running run", func(record scheduleRecord) bool { return len(record.Jobs["hold"].Running) == 1 })
	since := record.Jobs["hold"].Running[0].StartedAt
	server.waitForStderr("lando: skipped scheduled job hold: the run that started at " + since + " is still in progress.\n")
	record = f.waitForRecord("a skip count", func(record scheduleRecord) bool { return record.Jobs["hold"].Skipped != nil })
	if running := record.Jobs["hold"].Running; len(running) != 1 || running[0].StartedAt != since {
		t.Fatalf("running=%+v", running)
	}
	f.touch("release")
}

func TestScheduleServeRunsAllowJobsSideBySide(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("both", scheduleEverySecond, "allow", holdScript("started-$$", "release", 0)))
	f.waitForRecord("two runs at once", func(record scheduleRecord) bool { return len(record.Jobs["both"].Running) >= 2 })
	f.touch("release")
}

func TestScheduleServeReapsAdoptedOrphans(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("orphan", scheduleEverySecond, "skip",
		`[ -e orphan ] && exit 0; sleep 2 & echo $! > orphan; exit 0`))
	pid := f.readPid("orphan")
	// The job's shell may still be exiting when the pid file appears.
	scheduleEventually(t, "the scheduler to adopt the orphan", func() bool {
		_, parent, alive := scheduleProcessStat(pid)
		return alive && parent == server.cmd.Process.Pid
	})
	scheduleEventually(t, "the orphan to be reaped", func() bool {
		_, _, alive := scheduleProcessStat(pid)
		return !alive
	})
}

func TestScheduleServeSettlesARunWhoseBackgroundChildHoldsItsOutput(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("bg", scheduleEverySecond, "skip", `echo done; [ -e bg ] && exit 0; sleep 30 & echo $! > bg; exit 0`))
	pid := f.readPid("bg")
	record := f.waitForRecord("a settled run", func(record scheduleRecord) bool { return record.Jobs["bg"].LastResult != nil })
	if last := record.Jobs["bg"].LastResult; last.Outcome != scheduleOutcomeSucceeded || last.Output.Stdout != "done\n" {
		t.Fatalf("lastResult=%+v output=%+v", last, last.Output)
	}
	if _, _, alive := scheduleProcessStat(pid); !alive {
		t.Fatal("the background child was stopped")
	}
}

func TestScheduleServeStopExitsZeroAndStopsANestedChildInAnotherSession(t *testing.T) {
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Skip("setsid is unavailable")
	}
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("nest", scheduleEverySecond, "skip",
		`[ -e nested ] && exit 0; `+setsid+` sh -c 'echo $$ > nested.tmp; mv nested.tmp nested; exec sleep 300' & wait`))
	pid := f.readPid("nested")
	server.signal(syscall.SIGTERM)
	if code := server.wait(); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, server.stderrText())
	}
	scheduleEventually(t, "the nested child to stop", func() bool {
		state, _, alive := scheduleProcessStat(pid)
		return !alive || state == "Z"
	})
	if _, err := os.Lstat(filepath.Join(f.state, scheduleSocketFile)); !os.IsNotExist(err) {
		t.Fatalf("socket left after stop: %v", err)
	}
}

func TestScheduleServeRestartSettlesALostRunAsInterrupted(t *testing.T) {
	f := newScheduleFixture(t)
	job := scheduleJobText("hold", scheduleEverySecond, "skip", holdScript("started", "release", 0))
	first := f.serve(job)
	record := f.waitForRecord("a running run", func(record scheduleRecord) bool { return len(record.Jobs["hold"].Running) == 1 })
	lost := record.Jobs["hold"].Running[0]
	first.signal(syscall.SIGKILL)
	first.wait()
	f.touch("release")
	second := f.serve(job)
	second.waitForStderr("lando: scheduled job hold was interrupted (run " + lost.RunID[:8] + ").\n")
	record = f.record()
	if last := record.Jobs["hold"].LastResult; last == nil || *last != lost.interrupted() {
		t.Fatalf("lastResult=%+v", last)
	}
}

func TestScheduleServeExitsOneWhenTheStateDirectoryIsUnusable(t *testing.T) {
	f := newScheduleFixture(t)
	if err := os.WriteFile(f.state, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	server := f.start("schedule-serve", "--state", f.state, "--zone", "UTC", "--job", scheduleJobText("a", scheduleEverySecond, "skip", "true"))
	if code := server.wait(); code != 1 || !strings.HasPrefix(server.stderrText(), "lando: scheduled jobs cannot start: ") {
		t.Fatalf("exit=%d stderr=%q", code, server.stderrText())
	}
}

func TestScheduleServeExitsSixtyFourForAnInvalidJobTable(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.start("schedule-serve", "--state", f.state, "--zone", "UTC", "--job", `{"name":"a"}`)
	if code := server.wait(); code != 64 || !strings.HasPrefix(server.stderrText(), "lando: scheduled jobs cannot start: ") {
		t.Fatalf("exit=%d stderr=%q", code, server.stderrText())
	}
	if _, err := os.Lstat(f.state); !os.IsNotExist(err) {
		t.Fatal("state directory created for an invalid table")
	}
}

func TestScheduleServeSecondSchedulerExitsOneAndLeavesTheFirstIntact(t *testing.T) {
	f := newScheduleFixture(t)
	job := scheduleJobText("yearly", "0 0 0 1 1 *", "skip", "true")
	first := f.serve(job)
	socket := filepath.Join(f.state, scheduleSocketFile)
	before, err := os.Lstat(socket)
	if err != nil {
		t.Fatal(err)
	}
	recordBefore, _ := os.ReadFile(filepath.Join(f.state, scheduleRecordFile))
	second := f.start("schedule-serve", "--state", f.state, "--zone", "UTC", "--job", job)
	if code := second.wait(); code != 1 || !strings.Contains(second.stderrText(), errScheduleStateBusy.Error()) {
		t.Fatalf("exit=%d stderr=%q", code, second.stderrText())
	}
	after, err := os.Lstat(socket)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("socket replaced: %v", err)
	}
	if recordAfter, _ := os.ReadFile(filepath.Join(f.state, scheduleRecordFile)); !bytes.Equal(recordBefore, recordAfter) {
		t.Fatalf("record changed: %q -> %q", recordBefore, recordAfter)
	}
	client := f.run("yearly", "true")
	if code := client.wait(); code != 0 {
		t.Fatalf("first scheduler stopped serving: exit=%d stderr=%q", code, client.stderrText())
	}
	first.signal(syscall.SIGTERM)
	if code := first.wait(); code != 0 {
		t.Fatalf("first exit=%d", code)
	}
}

func TestScheduleServeExitsSixtyFourForAZoneNeitherTheHelperNorTheImageKnows(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.start("schedule-serve", "--state", f.state, "--zone", "Mars/Olympus_Mons", "--job", scheduleJobText("a", scheduleEverySecond, "skip", "true"))
	code, stderr := server.wait(), server.stderrText()
	if code != 64 || !strings.HasPrefix(stderr, "lando: scheduled jobs cannot start: time zone Mars/Olympus_Mons ") ||
		!strings.Contains(stderr, errScheduleZoneUnknown.Error()) || strings.Count(stderr, "\n") != 1 {
		t.Fatalf("exit=%d stderr=%q", code, stderr)
	}
}
