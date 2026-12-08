package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScheduleLaunchUsesPathCwdUmaskAndEnvironmentOfTheLaunch(t *testing.T) {
	bin, work := t.TempDir(), t.TempDir()
	script := "#!/bin/sh\npwd\numask\necho \"$MARK\"\nread pgrp < /proc/$$/stat; set -- $pgrp; [ \"$1\" = \"$5\" ] && echo own-group\necho err >&2\n"
	if err := os.WriteFile(filepath.Join(bin, "lando-schedule-probe"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	child, err := startScheduleChild([]string{"lando-schedule-probe"}, scheduleLaunch{
		env: []string{"PATH=/nonexistent:" + bin, "MARK=from-launch"}, cwd: work, umask: 0o027,
	})
	if err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	stdoutTail, stderrTail := &scheduleTail{}, &scheduleTail{}
	done := make(chan struct{})
	go func() { relayScheduleStream(child.stderr, &stderr, stderrTail); close(done) }()
	relayScheduleStream(child.stdout, &stdout, stdoutTail)
	<-done
	state, err := child.process.Wait()
	if err != nil || state.ExitCode() != 0 {
		t.Fatalf("state=%v err=%v", state, err)
	}
	want := work + "\n0027\nfrom-launch\nown-group\n"
	if stdout.String() != want || stderr.String() != "err\n" {
		t.Fatalf("stdout=%q stderr=%q", stdout.String(), stderr.String())
	}
	if output := scheduleOutputOf(stdoutTail, stderrTail); output.Stdout != want || output.Stderr != "err\n" || output.StdoutTruncated {
		t.Fatalf("output=%+v", output)
	}
}

func TestScheduleLaunchLooksUpOnlyOnTheLaunchPath(t *testing.T) {
	_, err := startScheduleChild([]string{"sh", "-c", "true"}, scheduleLaunch{env: []string{"PATH=/nonexistent"}, cwd: "/", umask: 0o022})
	var stderr bytes.Buffer
	if code := execLaunchFailure(helperIO{stderr: &stderr}, "sh", err); code != 127 || !strings.Contains(stderr.String(), "command not found") {
		t.Fatalf("code=%d stderr=%q", code, stderr.String())
	}
	text := filepath.Join(t.TempDir(), "text")
	if err := os.WriteFile(text, []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = startScheduleChild([]string{text}, scheduleLaunch{env: []string{"PATH=/bin"}, cwd: "/", umask: 0o022})
	if code := execLaunchFailure(helperIO{stderr: &stderr}, text, err); code != 126 {
		t.Fatalf("code=%d err=%v", code, err)
	}
}
