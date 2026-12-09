package main

import (
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

const scheduleHourly = "0 0 * * * *"

func TestScheduleRunWaitsForABusySkipJobThenRuns(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	first := f.run("job", "sh", "-c", holdScript("started", "release", 0))
	record := f.waitForRecord("a manual holder", func(record scheduleRecord) bool { return len(record.Jobs["job"].Running) == 1 })
	since := record.Jobs["job"].Running[0].StartedAt
	second := f.run("job", "sh", "-c", "echo second")
	second.waitForStderr("lando: waiting for scheduled job job: the run that started at " + since + " is still in progress.\n")
	if second.stdoutText() != "" {
		t.Fatalf("waiter ran early: %q", second.stdoutText())
	}
	f.touch("release")
	if code := first.wait(); code != 0 {
		t.Fatalf("first exit=%d stderr=%q", code, first.stderrText())
	}
	if code := second.wait(); code != 0 || second.stdoutText() != "second\n" {
		t.Fatalf("second exit=%d stdout=%q stderr=%q", code, second.stdoutText(), second.stderrText())
	}
}

func TestScheduleRunRecordsTheResultBeforeItsAck(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	client := f.run("job", "sh", "-c", "echo out; echo err >&2; exit 3")
	if code := client.wait(); code != 3 || client.stdoutText() != "out\n" || client.stderrText() != "err\n" {
		t.Fatalf("exit=%d stdout=%q stderr=%q", code, client.stdoutText(), client.stderrText())
	}
	last := f.record().Jobs["job"].LastResult
	want := scheduleOutput{Stdout: "out\n", Stderr: "err\n"}
	if last == nil || last.Outcome != scheduleOutcomeFailed || last.Trigger != scheduleTriggerManual || *last.ExitCode != 3 || *last.Output != want {
		t.Fatalf("lastResult=%+v", last)
	}
}

func TestScheduleRunLaunchFailureIsReportedAndRecorded(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	client := f.run("job", "lando-no-such-command")
	message := "lando: lando-no-such-command: command not found\n"
	if code := client.wait(); code != 127 || client.stderrText() != message {
		t.Fatalf("exit=%d stderr=%q", code, client.stderrText())
	}
	if last := f.record().Jobs["job"].LastResult; *last.ExitCode != 127 || last.Output.Stderr != message {
		t.Fatalf("lastResult=%+v", last)
	}
}

func TestScheduleRunLeavingWhileWaitingNeverHoldsTheJob(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	first := f.run("job", "sh", "-c", holdScript("started", "release", 0))
	f.waitForRecord("a manual holder", func(record scheduleRecord) bool { return len(record.Jobs["job"].Running) == 1 })
	waiter := f.run("job", "touch", "waiter-ran")
	waiter.waitForStderr("lando: waiting for scheduled job job")
	waiter.signal(syscall.SIGTERM)
	if code := waiter.wait(); code != 128+int(syscall.SIGTERM) {
		t.Fatalf("waiter exit=%d", code)
	}
	f.touch("release")
	if code := first.wait(); code != 0 {
		t.Fatalf("first exit=%d", code)
	}
	third := f.run("job", "true")
	if code := third.wait(); code != 0 || strings.Contains(third.stderrText(), "waiting") {
		t.Fatalf("third exit=%d stderr=%q", code, third.stderrText())
	}
	if _, err := os.Stat(f.path("waiter-ran")); !os.IsNotExist(err) {
		t.Fatal("the job of a client that left while waiting ran")
	}
	if last := f.record().Jobs["job"].LastResult; last.Outcome != scheduleOutcomeSucceeded {
		t.Fatalf("lastResult=%+v", last)
	}
}

func TestScheduleRunLostAfterGoIsRecordedInterruptedAndReleasesTheJob(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	holder := f.run("job", "sh", "-c", holdScript("started", "release", 0))
	record := f.waitForRecord("a manual holder", func(record scheduleRecord) bool { return len(record.Jobs["job"].Running) == 1 })
	lost := record.Jobs["job"].Running[0]
	holder.signal(syscall.SIGKILL)
	holder.wait()
	f.touch("release")
	record = f.waitForRecord("the lost run settled", func(record scheduleRecord) bool { return record.Jobs["job"].LastResult != nil })
	if last := record.Jobs["job"].LastResult; *last != lost.interrupted() || len(record.Jobs["job"].Running) != 0 {
		t.Fatalf("lastResult=%+v running=%+v", last, record.Jobs["job"].Running)
	}
	next := f.run("job", "true")
	if code := next.wait(); code != 0 || next.stderrText() != "" {
		t.Fatalf("next exit=%d stderr=%q", code, next.stderrText())
	}
}

func TestScheduleRunHoldSkipsTimedOccurrences(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("job", scheduleEverySecond, "skip", "true"))
	holder := f.run("job", "sh", "-c", holdScript("started", "release", 0))
	record := f.waitForRecord("a manual holder", func(record scheduleRecord) bool {
		running := record.Jobs["job"].Running
		return len(running) == 1 && running[0].Trigger == scheduleTriggerManual
	})
	server.waitForStderr("lando: skipped scheduled job job: the run that started at " + record.Jobs["job"].Running[0].StartedAt + " is still in progress.\n")
	f.touch("release")
	if code := holder.wait(); code != 0 {
		t.Fatalf("holder exit=%d", code)
	}
}

func TestScheduleRunStoppingRejectsWaitersAndInterruptsHolders(t *testing.T) {
	f := newScheduleFixture(t)
	server := f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	holder := f.run("job", "sh", "-c", holdScript("started", "release", 4))
	record := f.waitForRecord("a manual holder", func(record scheduleRecord) bool { return len(record.Jobs["job"].Running) == 1 })
	held := record.Jobs["job"].Running[0]
	waiter := f.run("job", "true")
	waiter.waitForStderr("lando: waiting for scheduled job job")
	server.signal(syscall.SIGTERM)
	if code := waiter.wait(); code != 125 || !strings.HasSuffix(waiter.stderrText(), "lando: cannot run scheduled job job: the scheduler is stopping.\n") {
		t.Fatalf("waiter exit=%d stderr=%q", code, waiter.stderrText())
	}
	if code := server.wait(); code != 0 {
		t.Fatalf("server exit=%d", code)
	}
	if last := f.record().Jobs["job"].LastResult; last == nil || *last != held.interrupted() {
		t.Fatalf("lastResult=%+v", last)
	}
	f.touch("release")
	if code := holder.wait(); code != 4 || !strings.Contains(holder.stderrText(), "lando: scheduled job job ran, but its result was not recorded: ") {
		t.Fatalf("holder exit=%d stderr=%q", code, holder.stderrText())
	}
	rejected := f.run("job", "true")
	start := time.Now()
	if code := rejected.wait(); code != 125 || time.Since(start) < scheduleDialBudget/2 {
		t.Fatalf("unreachable exit=%d after %s", code, time.Since(start))
	}
}

func TestScheduleRunExitCodesForArgvAndRejection(t *testing.T) {
	f := newScheduleFixture(t)
	if code := f.start("schedule-run", "--state", f.state, "--job", "job").wait(); code != 64 {
		t.Fatalf("bad argv exit=%d", code)
	}
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	unknown := f.run("other", "true")
	if code := unknown.wait(); code != 125 || !strings.HasPrefix(unknown.stderrText(), "lando: cannot run scheduled job other: ") {
		t.Fatalf("unknown job exit=%d stderr=%q", code, unknown.stderrText())
	}
}

// `schedule:run` cancellation is exec-run's: it signals the client's whole
// tree, and the tree is gone within exec-run's own grace. The client outlives
// the signal long enough to report how its job ended.
func TestScheduleRunUnderExecRunIsCancelledWithItsTree(t *testing.T) {
	f := newScheduleFixture(t)
	f.serve(scheduleJobText("job", scheduleHourly, "skip", "true"))
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("LANDO_TEST_SCHEDULE", "1")
	run := execRunStart(t, binary, "-test.run=^TestScheduleHelperProcess$", "--",
		"schedule-run", "--state", f.state, "--job", "job", "--",
		"sh", "-c", "echo $$ > job.tmp; mv job.tmp job; sleep 30 & echo $! > sleep.tmp; mv sleep.tmp sleep; wait")
	pids := []int{f.readPid("job"), f.readPid("sleep")}
	cancelled := time.Now()
	if err := run.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	state := execRunWait(t, run, 3*time.Second)
	if code := state.ExitCode(); code != 128+int(syscall.SIGTERM) {
		t.Fatalf("exec-run exit=%d stderr=%q", code, run.stderr.String())
	}
	for _, pid := range pids {
		if state, _, alive := scheduleProcessStat(pid); alive && state != "Z" {
			t.Fatalf("pid %d still running %s after cancel", pid, time.Since(cancelled))
		}
	}
	record := f.waitForRecord("the cancelled run settled", func(record scheduleRecord) bool { return record.Jobs["job"].LastResult != nil })
	if last := record.Jobs["job"].LastResult; last.Outcome != scheduleOutcomeSignalled || *last.Signal != int(syscall.SIGTERM) {
		t.Fatalf("lastResult=%+v", last)
	}
}
