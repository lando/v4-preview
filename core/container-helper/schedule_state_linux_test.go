package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestScheduleStateCreatesAPrivateDirectoryAndHoldsTheClaim(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	claim, err := claimScheduleState(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer claim.Close()
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		t.Fatalf("info=%v err=%v", info, err)
	}
	if second, err := claimScheduleState(dir); !errors.Is(err, errScheduleStateBusy) {
		if second != nil {
			second.Close()
		}
		t.Fatalf("second claim err=%v", err)
	}
	claim.Close()
	again, err := claimScheduleState(dir)
	if err != nil {
		t.Fatalf("claim after release: %v", err)
	}
	again.Close()
}

func TestScheduleStateRefusesAPathThatIsNotARealDirectory(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "file")
	link := filepath.Join(root, "link")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	target := t.TempDir()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{file, link, filepath.Join(root, "missing", "state")} {
		if claim, err := claimScheduleState(dir); err == nil {
			claim.Close()
			t.Fatalf("%s claimed", dir)
		}
	}
	if _, err := os.Stat(filepath.Join(target, scheduleClaimFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("claim created through the symbolic link")
	}
}

func TestScheduleStateSocketReplacesAStaleOneWithModeSixHundred(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, scheduleSocketFile)
	if err := os.WriteFile(path, []byte("stale"), 0o644); err != nil {
		t.Fatal(err)
	}
	listener, err := listenScheduleSocket(dir)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o600 {
		t.Fatalf("info=%v err=%v", info, err)
	}
	listener.Close()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("socket left after close: %v", err)
	}
}

func TestScheduleStateRefusesADirectoryOwnedByAnotherUser(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root to create a directory owned by another user")
	}
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(dir, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	if claim, err := claimScheduleState(dir); err == nil {
		claim.Close()
		t.Fatalf("%s was claimed despite belonging to another user", dir)
	}
}
