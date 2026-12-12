package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The scheduler owns Wait4 and signal handling, and the client owns signal
// handling, so each runs in a re-executed test binary rather than inside the
// Go test runner.
func TestScheduleHelperProcess(t *testing.T) {
	if os.Getenv("LANDO_TEST_SCHEDULE") != "1" {
		return
	}
	for index, arg := range os.Args {
		if arg == "--" {
			os.Exit(dispatch("lando-scheduler", os.Args[index+1:], helperIO{os.Stdin, os.Stdout, os.Stderr, nil}))
		}
	}
	os.Exit(125)
}

type scheduleFixture struct {
	t     *testing.T
	state string
	work  string
}

type scheduleProcess struct {
	t              *testing.T
	cmd            *exec.Cmd
	stdout, stderr string
	done           chan struct{}
}

func newScheduleFixture(t *testing.T) *scheduleFixture {
	t.Helper()
	// A short root keeps <state>/sock within the socket path limit.
	root, err := os.MkdirTemp("", "lsch")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	work := filepath.Join(root, "work")
	if err := os.Mkdir(work, 0o755); err != nil {
		t.Fatal(err)
	}
	return &scheduleFixture{t: t, state: filepath.Join(root, "state"), work: work}
}

func (f *scheduleFixture) path(name string) string { return filepath.Join(f.work, name) }

func (f *scheduleFixture) start(args ...string) *scheduleProcess {
	f.t.Helper()
	return f.startWithEnv(nil, args...)
}

// startWithEnv starts the helper with env added to the test's environment.
func (f *scheduleFixture) startWithEnv(env []string, args ...string) *scheduleProcess {
	f.t.Helper()
	binary, err := os.Executable()
	if err != nil {
		f.t.Fatal(err)
	}
	cmd := exec.Command(binary, append([]string{"-test.run=^TestScheduleHelperProcess$", "--"}, args...)...)
	cmd.Env = append(append(os.Environ(), env...), "LANDO_TEST_SCHEDULE=1")
	cmd.Dir = f.work
	stdout, err := os.CreateTemp(f.work, "stdout-*")
	if err != nil {
		f.t.Fatal(err)
	}
	defer stdout.Close()
	stderr, err := os.CreateTemp(f.work, "stderr-*")
	if err != nil {
		f.t.Fatal(err)
	}
	defer stderr.Close()
	// Files, not pipes, so background job descendants never hold Wait open.
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if err := cmd.Start(); err != nil {
		f.t.Fatal(err)
	}
	process := &scheduleProcess{t: f.t, cmd: cmd, stdout: stdout.Name(), stderr: stderr.Name(), done: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(process.done)
	}()
	f.t.Cleanup(func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-process.done:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-process.done
		}
	})
	return process
}

func scheduleJobText(name, schedule, overlap string, run any) string {
	data, err := json.Marshal(map[string]any{"name": name, "schedule": schedule, "overlap": overlap, "run": run})
	if err != nil {
		panic(err)
	}
	return string(data)
}

func (f *scheduleFixture) serve(jobs ...string) *scheduleProcess {
	return f.serveWithEnv(nil, jobs...)
}

func (f *scheduleFixture) serveWithEnv(env []string, jobs ...string) *scheduleProcess {
	args := []string{"schedule-serve", "--state", f.state, "--zone", "UTC"}
	for _, job := range jobs {
		args = append(args, "--job", job)
	}
	process := f.startWithEnv(env, args...)
	f.waitFor(filepath.Join(f.state, scheduleSocketFile), process)
	return process
}

func (f *scheduleFixture) run(job string, argv ...string) *scheduleProcess {
	return f.start(append([]string{"schedule-run", "--state", f.state, "--job", job, "--"}, argv...)...)
}

func (p *scheduleProcess) read(path string) string {
	data, _ := os.ReadFile(path)
	return string(data)
}

func (p *scheduleProcess) stdoutText() string { return p.read(p.stdout) }
func (p *scheduleProcess) stderrText() string { return p.read(p.stderr) }

func (p *scheduleProcess) wait() int {
	p.t.Helper()
	select {
	case <-p.done:
		return p.cmd.ProcessState.ExitCode()
	case <-time.After(10 * time.Second):
		p.t.Fatalf("process did not exit; stderr=%q", p.stderrText())
		return -1
	}
}

func (p *scheduleProcess) signal(sig syscall.Signal) {
	p.t.Helper()
	if err := p.cmd.Process.Signal(sig); err != nil {
		p.t.Fatal(err)
	}
}

func scheduleEventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (p *scheduleProcess) waitForStderr(text string) {
	p.t.Helper()
	scheduleEventually(p.t, "stderr "+strconv.Quote(text)+" in "+strconv.Quote(p.stderrText()), func() bool {
		return strings.Contains(p.stderrText(), text)
	})
}

func (f *scheduleFixture) waitFor(path string, process *scheduleProcess) {
	f.t.Helper()
	scheduleEventually(f.t, path, func() bool {
		if _, err := os.Lstat(path); err == nil {
			return true
		}
		select {
		case <-process.done:
			f.t.Fatalf("exited %d before %s: %q", process.cmd.ProcessState.ExitCode(), path, process.stderrText())
		default:
		}
		return false
	})
}

func (f *scheduleFixture) touch(name string) {
	f.t.Helper()
	if err := os.WriteFile(f.path(name), nil, 0o644); err != nil {
		f.t.Fatal(err)
	}
}

func (f *scheduleFixture) record() scheduleRecord {
	f.t.Helper()
	var record scheduleRecord
	data, err := os.ReadFile(filepath.Join(f.state, scheduleRecordFile))
	if err == nil {
		err = json.Unmarshal(data, &record)
	}
	if err != nil {
		f.t.Fatal(err)
	}
	return record
}

func (f *scheduleFixture) waitForRecord(what string, check func(scheduleRecord) bool) scheduleRecord {
	f.t.Helper()
	var record scheduleRecord
	scheduleEventually(f.t, "record with "+what, func() bool {
		record = f.record()
		return check(record)
	})
	return record
}

// readPid waits for a pid a job wrote and kills it when the test ends.
func (f *scheduleFixture) readPid(name string) int {
	f.t.Helper()
	var pid int
	scheduleEventually(f.t, name, func() bool {
		data, err := os.ReadFile(f.path(name))
		pid, err = strconv.Atoi(strings.TrimSpace(string(data)))
		return err == nil
	})
	f.t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	return pid
}

// scheduleProcessStat reads a process's state letter and parent, or reports
// that it no longer exists.
func scheduleProcessStat(pid int) (string, int, bool) {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return "", 0, false
	}
	fields := strings.Fields(string(data[strings.LastIndexByte(string(data), ')')+1:]))
	parent, _ := strconv.Atoi(fields[1])
	return fields[0], parent, true
}

// holdScript marks itself started, then runs until the test releases it.
func holdScript(started, release string, code int) string {
	return "touch " + started + "; while [ ! -e " + release + " ]; do sleep 0.02; done; exit " + strconv.Itoa(code)
}
