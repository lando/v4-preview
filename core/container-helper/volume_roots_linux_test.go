package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func TestResolveVolumeOwner(t *testing.T) {
	dir := t.TempDir()
	passwdPath := filepath.Join(dir, "passwd")
	groupPath := filepath.Join(dir, "group")
	if err := os.WriteFile(passwdPath, []byte(strings.Join([]string{
		"# comment",
		"root:x:0:0:root:/root:/bin/sh",
		"www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin",
		"elasticsearch:x:1000:0:elasticsearch:/usr/share/elasticsearch:/bin/bash",
		"solr:x:8983:8983::/home/solr:/bin/bash",
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(groupPath, []byte(strings.Join([]string{
		"root:x:0:",
		"www-data:x:33:",
		"staff:x:50:",
	}, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		spec       string
		passwd     string
		group      string
		wantUID    int
		wantGID    int
		wantErrSub string
	}{
		{"0:0", passwdPath, groupPath, 0, 0, ""},
		{"www-data", passwdPath, groupPath, 33, 33, ""},
		{"elasticsearch", passwdPath, groupPath, 1000, 0, ""},
		{"solr", passwdPath, groupPath, 8983, 8983, ""},
		{"www-data:staff", passwdPath, groupPath, 33, 50, ""},
		{"www-data:1005", passwdPath, groupPath, 33, 1005, ""},
		{"8983", passwdPath, groupPath, 8983, 8983, ""},
		{"1001", passwdPath, groupPath, 1001, 0, ""},
		{"1001:staff", passwdPath, groupPath, 1001, 50, ""},
		{"1001:1002", passwdPath, groupPath, 1001, 1002, ""},
		// Distroless / scratch with no /etc/passwd or /etc/group accepts numeric identities.
		{"65532:65532", filepath.Join(dir, "missing-passwd"), filepath.Join(dir, "missing-group"), 65532, 65532, ""},
		{"1001", filepath.Join(dir, "missing-passwd"), filepath.Join(dir, "missing-group"), 1001, 0, ""},
		// Error cases.
		{"ghost", passwdPath, groupPath, 0, 0, "not found"},
		{"www-data:ghost", passwdPath, groupPath, 0, 0, "not found"},
		{"www-data", filepath.Join(dir, "missing-passwd"), groupPath, 0, 0, "does not exist"},
		{"1001:staff", passwdPath, filepath.Join(dir, "missing-group"), 0, 0, "does not exist"},
		{"", passwdPath, groupPath, 0, 0, "invalid"},
		{":100", passwdPath, groupPath, 0, 0, "invalid"},
		{"1:2:3", passwdPath, groupPath, 0, 0, "invalid"},
	}
	for _, tc := range cases {
		uid, gid, err := resolveVolumeOwner(tc.spec, tc.passwd, tc.group)
		if tc.wantErrSub != "" {
			if err == nil || !strings.Contains(err.Error(), tc.wantErrSub) {
				t.Errorf("spec %q: expected error containing %q, got %v", tc.spec, tc.wantErrSub, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("spec %q: unexpected error: %v", tc.spec, err)
			continue
		}
		if uid != tc.wantUID || gid != tc.wantGID {
			t.Errorf("spec %q: got %d:%d, want %d:%d", tc.spec, uid, gid, tc.wantUID, tc.wantGID)
		}
	}
}

func TestExecuteVolumeRootInitModesRecursionAndSymlinkSafety(t *testing.T) {
	base := t.TempDir()

	// 1. Each-writer: non-recursive, sticky 1777 root.
	cacheRoot := filepath.Join(base, "node-cache")
	if err := os.MkdirAll(filepath.Join(cacheRoot, "existing-child"), 0o700); err != nil {
		t.Fatal(err)
	}
	// 2. Single-user: recursive, creates mountParents with target mode, does not follow symlinks.
	dataRoot := filepath.Join(base, "data")
	outside := filepath.Join(base, "outside-secret")
	if err := os.MkdirAll(filepath.Join(dataRoot, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataRoot, "sub", "seed.txt"), []byte("seed"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outside, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dataRoot, "link-outside")); err != nil {
		t.Fatal(err)
	}

	// Pick UID/GID pairs distinct from the test runner so chown is exercised even as root (uid 0).
	cacheUID := 20001
	dataUID := 20002
	if os.Getuid() == cacheUID {
		cacheUID = 20003
	}
	if os.Getuid() == dataUID {
		dataUID = 20004
	}

	type chownCall struct {
		path string
		uid  int
		gid  int
	}
	var calls []chownCall
	ops := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, displayPath string, uid, gid int) error {
			calls = append(calls, chownCall{path: displayPath, uid: uid, gid: gid})
			return nil
		},
		fchownat: func(_ int, _ string, displayPath string, uid, gid int) error {
			calls = append(calls, chownCall{path: displayPath, uid: uid, gid: gid})
			return nil
		},
	}

	spec := volumeRootInitSpec{
		Targets: []volumeRootTarget{
			{
				Path:      cacheRoot,
				User:      strconv.Itoa(cacheUID) + ":0",
				Mode:      "1777",
				Recursive: false,
			},
			{
				Path:         dataRoot,
				User:         strconv.Itoa(dataUID) + ":1002",
				Mode:         "0770",
				Recursive:    true,
				MountParents: []string{filepath.Join(dataRoot, "nested", "parent")},
			},
		},
	}
	needsSettle, err := executeVolumeRootInit(spec, ops)
	if err != nil {
		t.Fatalf("executeVolumeRootInit failed: %v", err)
	}
	if needsSettle {
		t.Fatalf("expected needsSettle=false without settleMarker")
	}

	// Verify exact POSIX sticky bit 01777 on cacheRoot and 0770 on dataRoot + created mountParents.
	var cacheStat, dataStat, parentStat syscall.Stat_t
	if err := syscall.Lstat(cacheRoot, &cacheStat); err != nil {
		t.Fatal(err)
	}
	if got := cacheStat.Mode & 0o7777; got != 0o1777 {
		t.Fatalf("cacheRoot mode = %04o, want 1777", got)
	}
	if err := syscall.Lstat(dataRoot, &dataStat); err != nil {
		t.Fatal(err)
	}
	if got := dataStat.Mode & 0o7777; got != 0o770 {
		t.Fatalf("dataRoot mode = %04o, want 0770", got)
	}
	if err := syscall.Lstat(filepath.Join(dataRoot, "nested", "parent"), &parentStat); err != nil {
		t.Fatal(err)
	}
	if (parentStat.Mode & syscall.S_IFMT) != syscall.S_IFDIR {
		t.Fatalf("expected nested/parent to be a directory")
	}
	if got := parentStat.Mode & 0o7777; got != 0o770 {
		t.Fatalf("mountParent mode = %04o, want 0770 (matching target mode)", got)
	}

	// Verify cacheRoot was NOT chowned recursively while dataRoot WAS, and outside target was never chowned.
	var chownedPaths []string
	for _, call := range calls {
		chownedPaths = append(chownedPaths, call.path)
		if call.path == outside {
			t.Fatalf("symlink escape: outside path %q was chowned", outside)
		}
		if call.path == filepath.Join(cacheRoot, "existing-child") {
			t.Fatalf("non-recursive target chowned child %q", call.path)
		}
	}
	sort.Strings(chownedPaths)
	expectedSubset := []string{
		cacheRoot,
		dataRoot,
		filepath.Join(dataRoot, "link-outside"),
		filepath.Join(dataRoot, "nested"),
		filepath.Join(dataRoot, "nested", "parent"),
		filepath.Join(dataRoot, "sub"),
		filepath.Join(dataRoot, "sub", "seed.txt"),
	}
	for _, want := range expectedSubset {
		found := false
		for _, got := range chownedPaths {
			if got == want {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("missing chown for %q in %v", want, chownedPaths)
		}
	}
}

func TestExecuteVolumeRootInitSkipsNoOpChownWhenOwnerMatches(t *testing.T) {
	base := t.TempDir()
	dataRoot := filepath.Join(base, "already-owned")
	if err := os.MkdirAll(filepath.Join(dataRoot, "child"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataRoot, "child", "file.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	var calls int
	ops := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, _ string, _, _ int) error {
			calls++
			return nil
		},
		fchownat: func(_ int, _ string, _ string, _, _ int) error {
			calls++
			return nil
		},
	}

	userSpec := strconv.Itoa(os.Getuid()) + ":" + strconv.Itoa(os.Getgid())
	_, err := executeVolumeRootInit(volumeRootInitSpec{
		Targets: []volumeRootTarget{{Path: dataRoot, User: userSpec, Mode: "0755", Recursive: true}},
	}, ops)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if calls != 0 {
		t.Fatalf("expected 0 chown calls when uid:gid already matches, got %d", calls)
	}
}

func TestExecuteVolumeRootInitRejectsSymlinkRootAndMountParentEscape(t *testing.T) {
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	if err := os.Mkdir(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	linkRoot := filepath.Join(base, "link-root")
	if err := os.Symlink(realDir, linkRoot); err != nil {
		t.Fatal(err)
	}
	ops := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown:     func(int, string, int, int) error { return nil },
		fchownat:   func(int, string, string, int, int) error { return nil },
	}
	_, err := executeVolumeRootInit(volumeRootInitSpec{
		Targets: []volumeRootTarget{{Path: linkRoot, User: "0:0", Mode: "0755"}},
	}, ops)
	if err == nil || !strings.Contains(err.Error(), "not a real directory") {
		t.Fatalf("expected symlink root error, got %v", err)
	}

	// Symlink in mountParent chain must also be rejected.
	escapedRoot := filepath.Join(base, "escaped")
	if err := os.Mkdir(escapedRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realDir, filepath.Join(escapedRoot, "a")); err != nil {
		t.Fatal(err)
	}
	_, err = executeVolumeRootInit(volumeRootInitSpec{
		Targets: []volumeRootTarget{{
			Path:         escapedRoot,
			User:         "1000:1000",
			Mode:         "0770",
			MountParents: []string{filepath.Join(escapedRoot, "a", "b")},
		}},
	}, ops)
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("expected symlink mountParent error, got %v", err)
	}
}

func TestParseVolumeRootInitSpecValidationAndDispatch(t *testing.T) {
	for _, bad := range []string{
		`{}`,
		`{"targets":[]}`,
		`{"targets":[{"path":"/","user":"0:0","mode":"0755"}]}`,
		`{"targets":[{"path":"relative","user":"0:0","mode":"0755"}]}`,
		`{"targets":[{"path":"/a/../b","user":"0:0","mode":"0755"}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"9999"}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"0755","mountParents":["/other/dir"]}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"0755","unknown":true}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"0755","settleMarker":"../escape"}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"0755","settleMarker":".other"}]}`,
		`{"targets":[{"path":"/data","user":"0:0","mode":"0755"}]} trailing`,
	} {
		if _, err := parseVolumeRootInitSpec(bad); err == nil {
			t.Errorf("expected parse error for %s", bad)
		}
	}

	var out, stderr bytes.Buffer
	if code := dispatch("lando-container-helper", []string{initVolumeRootsCommand}, helperIO{stdout: &out, stderr: &stderr}); code != 64 {
		t.Fatalf("missing arg code = %d, want 64 (stderr=%q)", code, stderr.String())
	}

	// Valid dispatch over temp dir as current process uid:gid.
	dir := filepath.Join(t.TempDir(), "vol")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(volumeRootInitSpec{
		Targets: []volumeRootTarget{{
			Path: dir,
			User: strconv.Itoa(os.Getuid()) + ":" + strconv.Itoa(os.Getgid()),
			Mode: "1777",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	out.Reset()
	stderr.Reset()
	if code := dispatch("lando-container-helper", []string{initVolumeRootsCommand, string(payload)}, helperIO{stdout: &out, stderr: &stderr}); code != 0 {
		t.Fatalf("valid dispatch failed: code=%d stderr=%q", code, stderr.String())
	}
	var st syscall.Stat_t
	if err := syscall.Lstat(dir, &st); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.Mode&0o7777, uint32(0o1777)) {
		t.Fatalf("got mode %04o, want 1777", st.Mode&0o7777)
	}
}

func TestVolumeRootInitTwoPassSettleMarkerSkipsPopulatedBatchTargets(t *testing.T) {
	base := t.TempDir()
	emptyDir := filepath.Join(base, "empty")
	populatedDir := filepath.Join(base, "populated")
	if err := os.Mkdir(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(populatedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(populatedDir, "seed.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	targetUID := 20010
	if os.Getuid() == targetUID {
		targetUID = 20011
	}
	userSpec := strconv.Itoa(targetUID) + ":0"
	markerEmpty := ".lando-volinit-0123456789abcdef"
	markerPop := ".lando-volinit-fedcba9876543210"
	spec := volumeRootInitSpec{
		Targets: []volumeRootTarget{
			{Path: emptyDir, User: userSpec, Mode: "0770", Recursive: true, SettleMarker: markerEmpty},
			{Path: populatedDir, User: userSpec, Mode: "0755", Recursive: true, SettleMarker: markerPop},
		},
	}

	var passCalls []string
	ops := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, displayPath string, _, _ int) error {
			passCalls = append(passCalls, displayPath)
			return nil
		},
		fchownat: func(_ int, _ string, displayPath string, _, _ int) error {
			passCalls = append(passCalls, displayPath)
			return nil
		},
	}

	// Pass 1: initializes both targets, writes marker only into emptyDir, returns needsSettle=true.
	needsSettle, err := executeVolumeRootInit(spec, ops)
	if err != nil {
		t.Fatalf("pass 1 failed: %v", err)
	}
	if !needsSettle {
		t.Fatalf("pass 1 expected needsSettle=true")
	}
	if _, err := os.Lstat(filepath.Join(emptyDir, markerEmpty)); err != nil {
		t.Fatalf("expected settle marker in emptyDir: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(populatedDir, markerPop)); !os.IsNotExist(err) {
		t.Fatalf("did not expect settle marker in populatedDir, got err=%v", err)
	}

	// Pass 2: removes marker from emptyDir and skips populatedDir completely (no redundant re-walk!).
	passCalls = nil
	needsSettle, err = executeVolumeRootInit(spec, ops)
	if err != nil {
		t.Fatalf("pass 2 failed: %v", err)
	}
	if needsSettle {
		t.Fatalf("pass 2 expected needsSettle=false")
	}
	if !reflect.DeepEqual(passCalls, []string{emptyDir}) {
		t.Fatalf("pass 2 chowned %v, want only [%q] (skipping populated target)", passCalls, emptyDir)
	}
	entries, err := os.ReadDir(emptyDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected emptyDir to be empty after pass 2, got %d entries", len(entries))
	}
	var st syscall.Stat_t
	if err := syscall.Lstat(emptyDir, &st); err != nil {
		t.Fatal(err)
	}
	if got := st.Mode & 0o7777; got != 0o0770 {
		t.Fatalf("emptyDir mode = %04o, want 0770", got)
	}
}

func TestVolumeRootInitCrashRecoveryAndDeferredMarkerWrite(t *testing.T) {
	base := t.TempDir()
	emptyDir := filepath.Join(base, "empty")
	secondDir := filepath.Join(base, "second")
	if err := os.Mkdir(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(secondDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secondDir, "data.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	targetUID := 20020
	if os.Getuid() == targetUID {
		targetUID = 20021
	}
	userSpec := strconv.Itoa(targetUID) + ":0"

	// Part 1: If a later target fails in Phase 1, earlier empty targets must NOT get markers written.
	failSpec := volumeRootInitSpec{
		Targets: []volumeRootTarget{
			{Path: emptyDir, User: userSpec, Mode: "0770", Recursive: true, SettleMarker: ".lando-volinit-0123456789ab-run000000001"},
			{Path: secondDir, User: userSpec, Mode: "0755", Recursive: true, SettleMarker: ".lando-volinit-fedcba987654-run000000001"},
		},
	}
	failOps := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, displayPath string, _, _ int) error {
			if displayPath == secondDir {
				return errors.New("simulated chown failure")
			}
			return nil
		},
		fchownat: func(_ int, _ string, _ string, _, _ int) error { return nil },
	}
	if _, err := executeVolumeRootInit(failSpec, failOps); err == nil {
		t.Fatal("expected batch error when second target fails")
	}
	if entries, err := os.ReadDir(emptyDir); err != nil || len(entries) != 0 {
		t.Fatalf("expected no marker written to emptyDir on failed batch, got entries=%v err=%v", entries, err)
	}

	// Part 2: Even if a stale marker from a crashed earlier run exists on emptyDir,
	// a fresh retry with a new run nonce cleans the stale marker and initializes all targets.
	staleMarker := filepath.Join(emptyDir, ".lando-volinit-0123456789ab-crashed00001")
	if err := os.WriteFile(staleMarker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	retrySpec := volumeRootInitSpec{
		Targets: []volumeRootTarget{
			{Path: emptyDir, User: userSpec, Mode: "0770", Recursive: true, SettleMarker: ".lando-volinit-0123456789ab-retry0000002"},
			{Path: secondDir, User: userSpec, Mode: "0755", Recursive: true, SettleMarker: ".lando-volinit-fedcba987654-retry0000002"},
		},
	}
	var chowned []string
	okOps := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, displayPath string, _, _ int) error {
			chowned = append(chowned, displayPath)
			return nil
		},
		fchownat: func(_ int, _ string, displayPath string, _, _ int) error {
			chowned = append(chowned, displayPath)
			return nil
		},
	}
	needsSettle, err := executeVolumeRootInit(retrySpec, okOps)
	if err != nil {
		t.Fatalf("retry failed: %v", err)
	}
	if !needsSettle {
		t.Fatal("expected retry pass 1 to request settle pass for emptyDir")
	}
	if _, err := os.Lstat(staleMarker); !os.IsNotExist(err) {
		t.Fatalf("expected stale marker to be removed, got err=%v", err)
	}
	if _, err := os.Lstat(filepath.Join(emptyDir, ".lando-volinit-0123456789ab-retry0000002")); err != nil {
		t.Fatalf("expected new run settle marker on emptyDir: %v", err)
	}
	foundSecond := false
	for _, p := range chowned {
		if p == secondDir {
			foundSecond = true
		}
	}
	if !foundSecond {
		t.Fatalf("expected secondDir to be chowned on retry, got %v", chowned)
	}
}

func TestVolumeRootInitSettleOnlyPreservesOwnerModeAndCopiedContent(t *testing.T) {
	base := t.TempDir()
	emptyDir := filepath.Join(base, "empty")
	populatedDir := filepath.Join(base, "populated")
	if err := os.Mkdir(emptyDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(emptyDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(populatedDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(populatedDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(populatedDir, "image-file.txt"), []byte("from-image"), 0o640); err != nil {
		t.Fatal(err)
	}

	if _, err := parseVolumeRootInitSpec(`{"targets":[{"path":"/var/lib/mysql","settleOnly":true}]}`); err == nil {
		t.Fatal("expected parse error when settleOnly omits settleMarker")
	}
	if _, err := parseVolumeRootInitSpec(`{"targets":[{"path":"/var/lib/mysql","settleOnly":true,"settleMarker":".lando-volinit-0123456789ab-run000000001","user":"0:0"}]}`); err == nil {
		t.Fatal("expected parse error when settleOnly also sets user")
	}

	markerEmpty := ".lando-volinit-0123456789ab-run000000001"
	markerPop := ".lando-volinit-fedcba987654-run000000001"
	rawSpec, err := json.Marshal(volumeRootInitSpec{
		Targets: []volumeRootTarget{
			{Path: emptyDir, SettleOnly: true, SettleMarker: markerEmpty},
			{Path: populatedDir, SettleOnly: true, SettleMarker: markerPop},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	spec, err := parseVolumeRootInitSpec(string(rawSpec))
	if err != nil {
		t.Fatalf("parseVolumeRootInitSpec failed: %v", err)
	}

	chownCalls := 0
	ops := volumeRootOps{
		passwdPath: filepath.Join(base, "no-passwd"),
		groupPath:  filepath.Join(base, "no-group"),
		fchown: func(_ int, _ string, _, _ int) error {
			chownCalls++
			return nil
		},
		fchownat: func(_ int, _ string, _ string, _, _ int) error {
			chownCalls++
			return nil
		},
	}

	needsSettle, err := executeVolumeRootInit(spec, ops)
	if err != nil {
		t.Fatalf("pass 1 failed: %v", err)
	}
	if !needsSettle {
		t.Fatal("pass 1 expected needsSettle=true for emptyDir")
	}
	if chownCalls != 0 {
		t.Fatalf("pass 1 called chown %d times, want 0", chownCalls)
	}
	if _, err := os.Lstat(filepath.Join(emptyDir, markerEmpty)); err != nil {
		t.Fatalf("expected settle marker in emptyDir: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(populatedDir, markerPop)); !os.IsNotExist(err) {
		t.Fatalf("did not expect settle marker in populatedDir, got err=%v", err)
	}

	needsSettle, err = executeVolumeRootInit(spec, ops)
	if err != nil {
		t.Fatalf("pass 2 failed: %v", err)
	}
	if needsSettle {
		t.Fatal("pass 2 expected needsSettle=false")
	}
	if chownCalls != 0 {
		t.Fatalf("pass 2 called chown %d times, want 0", chownCalls)
	}
	if entries, err := os.ReadDir(emptyDir); err != nil || len(entries) != 0 {
		t.Fatalf("expected emptyDir empty after pass 2, got entries=%v err=%v", entries, err)
	}
	for _, dir := range []string{emptyDir, populatedDir} {
		var st syscall.Stat_t
		if err := syscall.Lstat(dir, &st); err != nil {
			t.Fatal(err)
		}
		if got := st.Mode & 0o7777; got != 0o0750 {
			t.Fatalf("%s mode = %04o, want 0750", dir, got)
		}
	}
	data, err := os.ReadFile(filepath.Join(populatedDir, "image-file.txt"))
	if err != nil || string(data) != "from-image" {
		t.Fatalf("populatedDir content changed: data=%q err=%v", string(data), err)
	}
}

func TestVolumeRootInitFailureRemovesTheMarkersItWrote(t *testing.T) {
	base := t.TempDir()
	settled := filepath.Join(base, "settled")
	blocked := filepath.Join(base, "blocked")
	marker := ".lando-volinit-0123456789ab-run000000001"
	for _, dir := range []string{settled, blocked} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(settled, marker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(blocked, marker), 0o755); err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(volumeRootInitSpec{Targets: []volumeRootTarget{
		{Path: blocked, SettleOnly: true, SettleMarker: marker},
		{Path: settled, SettleOnly: true, SettleMarker: marker},
	}})
	if err != nil {
		t.Fatal(err)
	}
	var out, stderr bytes.Buffer
	streams := helperIO{stdout: &out, stderr: &stderr}
	if code := dispatch("lando-container-helper", []string{initVolumeRootsCommand, string(payload)}, streams); code != 1 {
		t.Fatalf("exit = %d, want 1; stderr=%s", code, stderr.String())
	}
	if _, err := os.Lstat(filepath.Join(settled, marker)); !os.IsNotExist(err) {
		t.Fatalf("marker must be removed after a failure, got err=%v", err)
	}
}

func TestDecisiveRootNeedsAnOwnerOrModeThatServesNonRoot(t *testing.T) {
	cases := []struct {
		name   string
		uid    uint32
		gid    uint32
		mode   uint32
		euid   int
		groups []int
		want   bool
	}{
		{"root alone", 0, 0, 0o755, 0, []int{0}, false},
		{"root alone seen by a user", 0, 0, 0o755, 1000, []int{1000}, false},
		{"image user", 1000, 1000, 0o755, 0, []int{0}, true},
		{"world writable", 0, 0, 0o1777, 0, []int{0}, true},
		{"group writable by the user's group", 0, 0, 0o775, 1001, []int{0}, true},
		{"group writable by another group", 0, 50, 0o775, 1001, []int{0}, false},
		{"group writable says nothing to root", 0, 0, 0o775, 0, []int{0}, false},
	}
	for _, tc := range cases {
		st := syscall.Stat_t{Uid: tc.uid, Gid: tc.gid, Mode: tc.mode}
		if got := decisiveRoot(st, tc.euid, tc.groups); got != tc.want {
			t.Errorf("%s: decisiveRoot = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestVolumeRootInitDecisiveOnlyLeavesARootOwnedVolumeUntouched(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("needs a root-owned directory")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(decisiveOnly bool) int {
		payload, err := json.Marshal(volumeRootInitSpec{Targets: []volumeRootTarget{{
			Path: dir, SettleOnly: true, DecisiveOnly: decisiveOnly, SettleMarker: ".lando-volinit-0123456789ab-run000000001",
		}}})
		if err != nil {
			t.Fatal(err)
		}
		var out, stderr bytes.Buffer
		return dispatch("lando-container-helper", []string{initVolumeRootsCommand, string(payload)}, helperIO{stdout: &out, stderr: &stderr})
	}
	if code := run(true); code != initVolumeRootsIndecisiveCode {
		t.Fatalf("decisiveOnly exit = %d, want %d", code, initVolumeRootsIndecisiveCode)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("indecisive root must stay empty, got %v err=%v", entries, err)
	}
	if code := run(false); code != initVolumeRootsSettleExitCode {
		t.Fatalf("unconditional exit = %d, want %d", code, initVolumeRootsSettleExitCode)
	}
}
