package main

import (
	"errors"
	"slices"
	"testing"
)

func TestScheduleTableParsesServeArgvAndBothRunForms(t *testing.T) {
	options, err := parseScheduleServeArgs([]string{
		"--state", "/tmp/lando-schedule-0123456789abcdef", "--zone", "America/Chicago",
		"--job", `{"name":"shell","schedule":"0 */5 * * * *","run":"echo \"$HOME\"","overlap":"skip"}`,
		"--job", `{"name":"list","schedule":"0 0 3 * * *","run":["php","-r","echo 1;"],"overlap":"allow"}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	if options.state != "/tmp/lando-schedule-0123456789abcdef" || options.zone != "America/Chicago" || len(options.jobs) != 2 {
		t.Fatalf("options=%+v", options)
	}
	shell, list := options.jobs[0], options.jobs[1]
	if shell.name != "shell" || shell.overlap != scheduleOverlapSkip || !slices.Equal(shell.argv, []string{"sh", "-c", `echo "$HOME"`}) {
		t.Fatalf("shell job=%+v", shell)
	}
	if list.overlap != scheduleOverlapAllow || !slices.Equal(list.argv, []string{"php", "-r", "echo 1;"}) || list.timing.zone.String() != "America/Chicago" {
		t.Fatalf("list job=%+v", list)
	}
}

func TestScheduleTableRejectsInvalidServeArgv(t *testing.T) {
	job := func(fields string) string { return `{"name":"a","schedule":"* * * * * *",` + fields + `}` }
	valid := job(`"run":"true","overlap":"skip"`)
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"no job", []string{"--state", "/tmp/s", "--zone", "UTC"}},
		{"relative state", []string{"--state", "tmp/s", "--zone", "UTC", "--job", valid}},
		{"state given twice", []string{"--state", "/tmp/s", "--state", "/tmp/t", "--zone", "UTC", "--job", valid}},
		{"unknown flag", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", valid, "--stop-signal", "TERM"}},
		{"zone not in embedded data", []string{"--state", "/tmp/s", "--zone", "Mars/Base", "--job", valid}},
		{"unknown job key", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":"true","overlap":"skip","env":{}`)}},
		{"missing overlap", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":"true"`)}},
		{"empty run", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":"","overlap":"skip"`)}},
		{"empty argv", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":[],"overlap":"skip"`)}},
		{"empty program", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":["","x"],"overlap":"skip"`)}},
		{"bad overlap", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", job(`"run":"true","overlap":"queue"`)}},
		{"trailing data", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", valid + "{}"}},
		{"bad schedule", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", `{"name":"a","schedule":"61 * * * * *","run":"true","overlap":"skip"}`}},
		{"bad name", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", `{"name":"1a","schedule":"* * * * * *","run":"true","overlap":"skip"}`}},
		{"duplicate name", []string{"--state", "/tmp/s", "--zone", "UTC", "--job", valid, "--job", valid}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if options, err := parseScheduleServeArgs(tc.args); err == nil {
				t.Fatalf("accepted: %+v", options)
			}
		})
	}
}

func TestScheduleTableParsesRunArgv(t *testing.T) {
	options, err := parseScheduleRunArgs([]string{"--state", "/tmp/s", "--job", "nightly", "--", "sh", "-c", "exit 3"})
	if err != nil || options.state != "/tmp/s" || options.job != "nightly" || !slices.Equal(options.argv, []string{"sh", "-c", "exit 3"}) {
		t.Fatalf("options=%+v err=%v", options, err)
	}
	for _, args := range [][]string{
		{"--state", "/tmp/s", "--job", "nightly", "--"},
		{"--state", "/tmp/s", "--job", "nightly", "--", ""},
		{"--state", "s", "--job", "nightly", "--", "true"},
		{"--job", "nightly", "--state", "/tmp/s", "--", "true"},
		{"--state", "/tmp/s", "--job", "-x", "--", "true"},
	} {
		if _, err := parseScheduleRunArgs(args); !errors.Is(err, errScheduleArgv) {
			t.Fatalf("%q: err=%v", args, err)
		}
	}
}
