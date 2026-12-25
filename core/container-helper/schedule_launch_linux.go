package main

import (
	"io"
	"os"
	"strings"
	"syscall"
)

// scheduleLaunch is what a run of a job gets: the scheduler's environment,
// working directory, and umask. A manual run receives the same values in GO.
type scheduleLaunch struct {
	env   []string
	cwd   string
	umask int
}

type scheduleChild struct {
	process        *os.Process
	stdout, stderr *os.File
}

func scheduleEnvValue(env []string, name string) string {
	for _, entry := range env {
		if key, value, ok := strings.Cut(entry, "="); ok && key == name {
			return value
		}
	}
	return ""
}

// startScheduleChild starts argv in its own process group with stdin from
// /dev/null and its output on two pipes, which the caller relays. The program
// is looked up on the PATH of the environment the job gets. The scheduler and
// the schedule-run client both launch jobs here.
func startScheduleChild(argv []string, launch scheduleLaunch) (scheduleChild, error) {
	path, err := execLookPath(argv[0], scheduleEnvValue(launch.env, "PATH"))
	if err != nil {
		return scheduleChild{}, err
	}
	stdin, err := os.Open(os.DevNull)
	if err != nil {
		return scheduleChild{}, err
	}
	defer stdin.Close()
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		return scheduleChild{}, err
	}
	defer stdoutWrite.Close()
	stderrRead, stderrWrite, err := os.Pipe()
	if err != nil {
		stdoutRead.Close()
		return scheduleChild{}, err
	}
	defer stderrWrite.Close()
	// The umask is process-wide; only the goroutine that launches jobs creates files.
	previous := syscall.Umask(launch.umask)
	process, err := os.StartProcess(path, argv, &os.ProcAttr{
		Dir:   launch.cwd,
		Env:   launch.env,
		Files: []*os.File{stdin, stdoutWrite, stderrWrite},
		Sys:   &syscall.SysProcAttr{Setpgid: true},
	})
	syscall.Umask(previous)
	if err != nil {
		stdoutRead.Close()
		stderrRead.Close()
		return scheduleChild{}, err
	}
	return scheduleChild{process: process, stdout: stdoutRead, stderr: stderrRead}, nil
}

// relayScheduleStream copies a job's stream unchanged to sink and into tail
// until every writer closes it. A failing sink never stops the job's output
// from being drained.
func relayScheduleStream(source *os.File, sink io.Writer, tail *scheduleTail) {
	defer source.Close()
	buffer := make([]byte, 32*1024)
	for {
		n, err := source.Read(buffer)
		if n > 0 {
			_, _ = tail.Write(buffer[:n])
			_, _ = sink.Write(buffer[:n])
		}
		if err != nil {
			return
		}
	}
}

func scheduleOutputOf(stdout, stderr *scheduleTail) scheduleOutput {
	output := scheduleOutput{}
	output.Stdout, output.StdoutTruncated = stdout.snapshot()
	output.Stderr, output.StderrTruncated = stderr.snapshot()
	return output
}
