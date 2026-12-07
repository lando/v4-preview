package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// statLine builds a proc stat line with the fields the walker reads: pid, comm,
// state, parent, and the start time at field 22.
func statLine(pid int, name string, parent int) string {
	return fmt.Sprintf("%d (%s) S %d%s 456", pid, name, parent, strings.Repeat(" 0", 17))
}

func TestExecProcStatParentParser(t *testing.T) {
	for _, data := range []string{"73 (a name) S 19 0", "73 (a ) ( tricky\nname)) Z 19 0"} {
		p, err := execStatParent(data, 73)
		if err != nil || p != 19 {
			t.Fatalf("parse %q: %d %v", data, p, err)
		}
	}
	for _, data := range []string{"74 (wrong pid) S 19", "73 (missing close S 19", "73 (x) S nope", "73 (x) S -1", "73 (x) S"} {
		if _, err := execStatParent(data, 73); err == nil {
			t.Fatalf("accepted %q", data)
		}
	}
}

func TestExecProcNamespaceIsValidatedOnEveryScan(t *testing.T) {
	root := t.TempDir()
	os.Mkdir(filepath.Join(root, "self"), 0700)
	os.Mkdir(filepath.Join(root, "73"), 0700)
	os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0600)
	os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t73\n"), 0600)
	os.WriteFile(filepath.Join(root, "73", "stat"), []byte(statLine(73, "self", 0)), 0600)
	if _, err := execDescendantsAt(root, 73); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(74, "ancestor-self", 0)), 0600)
	if children, err := execDescendantsAt(root, 73); err == nil || len(children) != 0 {
		t.Fatalf("namespace change accepted: %v %v", children, err)
	}
	os.WriteFile(filepath.Join(root, "self", "stat"), []byte(statLine(73, "self", 0)), 0600)
	os.WriteFile(filepath.Join(root, "self", "status"), []byte("NStgid:\t73 73\n"), 0600)
	if children, err := execDescendantsAt(root, 73); err == nil || len(children) != 0 {
		t.Fatalf("coincident ancestor accepted: %v %v", children, err)
	}
}

func TestExecDescendantsRefusesUnsupportedProc(t *testing.T) {
	for _, scenario := range []string{"missing-proc", "mismatched-namespace", "coincident-ancestor", "missing-nstgid", "malformed-nstgid", "wrong-nstgid"} {
		t.Run(scenario, func(t *testing.T) {
			procRoot := t.TempDir()
			if scenario != "missing-proc" {
				os.Mkdir(filepath.Join(procRoot, "self"), 0700)
				stat := statLine(73, "self", 0)
				if scenario == "mismatched-namespace" {
					stat = statLine(2147483647, "ancestor-namespace", 0)
				}
				status := "NStgid:\t73\n"
				switch scenario {
				case "coincident-ancestor":
					status = "NStgid:\t73 73\n"
				case "missing-nstgid":
					status = "Name:\ttest\n"
				case "malformed-nstgid":
					status = "NStgid:\tnope\n"
				case "wrong-nstgid":
					status = "NStgid:\t74\n"
				}
				os.WriteFile(filepath.Join(procRoot, "self", "stat"), []byte(stat), 0600)
				os.WriteFile(filepath.Join(procRoot, "self", "status"), []byte(status), 0600)
			}
			if _, err := execDescendantsAt(procRoot, 73); err == nil {
				t.Fatal("accepted unsupported proc")
			}
		})
	}
}

func TestExecStatStartReadsFieldTwentyTwo(t *testing.T) {
	line := "1234 (sh) S 1200 1234 1234 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10"
	start, err := execStatStart(line)
	if err != nil {
		t.Fatal(err)
	}
	if start != 987654 {
		t.Fatalf("start=%d want 987654", start)
	}
	parent, err := execStatParent(line, 1234)
	if err != nil || parent != 1200 {
		t.Fatalf("parent=%d err=%v", parent, err)
	}
	if _, err = execStatStart("1234 (sh) S 1200"); err == nil {
		t.Fatal("short stat accepted")
	}
}

func TestExecStatusCatches(t *testing.T) {
	// SigCgt bit 15 is 0x4000; a default disposition has it clear.
	if catches, err := execStatusCatches("Name:\tsh\nSigCgt:\t0000000000004000\n", syscall.SIGTERM); err != nil || !catches {
		t.Fatalf("caught TERM: %v %v", catches, err)
	}
	if catches, err := execStatusCatches("SigCgt:\t0000000000000000\n", syscall.SIGTERM); err != nil || catches {
		t.Fatalf("default disposition read as caught: %v %v", catches, err)
	}
	if _, err := execStatusCatches("Name:\tsh\n", syscall.SIGTERM); err == nil {
		t.Fatal("a status without SigCgt was accepted")
	}
	if _, err := execStatusCatches("SigCgt:\tnot-hex\n", syscall.SIGTERM); err == nil {
		t.Fatal("a malformed SigCgt mask was accepted")
	}
}
