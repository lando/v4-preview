package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

const (
	initVolumeRootsCommand        = "init-volume-roots"
	initVolumeRootsUsage          = "lando-container-helper init-volume-roots <json>"
	initVolumeRootsSettleExitCode = 10
	initVolumeRootsIndecisiveCode = 11
	settleMarkerPrefix            = ".lando-volinit-"
	maxContainerID                = 4294967295
	atSymlinkNoFollow             = 0x100
)

var errIndecisiveRoot = errors.New("volume root is owned by root alone")

type volumeRootInitSpec struct {
	Targets []volumeRootTarget `json:"targets"`
}

type volumeRootTarget struct {
	Path         string   `json:"path"`
	User         string   `json:"user,omitempty"`
	Mode         string   `json:"mode,omitempty"`
	Recursive    bool     `json:"recursive,omitempty"`
	MountParents []string `json:"mountParents,omitempty"`
	SettleMarker string   `json:"settleMarker,omitempty"`
	SettleOnly   bool     `json:"settleOnly,omitempty"`
	DecisiveOnly bool     `json:"decisiveOnly,omitempty"`
}

type passwdEntry struct {
	name string
	uid  uint32
	gid  uint32
}

type groupEntry struct {
	name string
	gid  uint32
}

type volumeRootOps struct {
	passwdPath string
	groupPath  string
	fchown     func(fd int, displayPath string, uid, gid int) error
	fchownat   func(dirFD int, name string, displayPath string, uid, gid int) error
}

func defaultVolumeRootOps() volumeRootOps {
	return volumeRootOps{
		passwdPath: "/etc/passwd",
		groupPath:  "/etc/group",
		fchown: func(fd int, _ string, uid, gid int) error {
			return syscall.Fchown(fd, uid, gid)
		},
		fchownat: func(dirFD int, name string, _ string, uid, gid int) error {
			return syscall.Fchownat(dirFD, name, uid, gid, atSymlinkNoFollow)
		},
	}
}

func runInitVolumeRoots(args []string, streams helperIO) int {
	if len(args) != 1 || strings.TrimSpace(args[0]) == "" {
		fmt.Fprintln(streams.stderr, "Usage: "+initVolumeRootsUsage)
		return 64
	}
	spec, err := parseVolumeRootInitSpec(args[0])
	if err != nil {
		fmt.Fprintf(streams.stderr, "init-volume-roots: %v\n", err)
		return 1
	}
	needsSettle, err := executeVolumeRootInit(spec, defaultVolumeRootOps())
	if errors.Is(err, errIndecisiveRoot) {
		return initVolumeRootsIndecisiveCode
	}
	if err != nil {
		removeSettleMarkers(spec.Targets)
		fmt.Fprintf(streams.stderr, "init-volume-roots: %v\n", err)
		return 1
	}
	if needsSettle {
		return initVolumeRootsSettleExitCode
	}
	return 0
}

func parseVolumeRootInitSpec(raw string) (volumeRootInitSpec, error) {
	var spec volumeRootInitSpec
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&spec); err != nil {
		return spec, fmt.Errorf("invalid specification JSON: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return spec, errors.New("unexpected trailing data in specification JSON")
	}
	if len(spec.Targets) == 0 {
		return spec, errors.New("specification must contain at least one target")
	}
	for i, target := range spec.Targets {
		if err := validateCanonicalContainerPath(target.Path); err != nil {
			return spec, fmt.Errorf("target[%d].path %q: %w", i, target.Path, err)
		}
		if target.SettleOnly {
			if target.SettleMarker == "" {
				return spec, fmt.Errorf("target[%d].settleMarker must be non-empty when settleOnly is true", i)
			}
			if err := validateSettleMarker(target.SettleMarker); err != nil {
				return spec, fmt.Errorf("target[%d].settleMarker %q: %w", i, target.SettleMarker, err)
			}
			if target.User != "" || target.Mode != "" || target.Recursive || len(target.MountParents) > 0 {
				return spec, fmt.Errorf("target[%d]: settleOnly cannot be combined with user, mode, recursive, or mountParents", i)
			}
			continue
		}
		if target.DecisiveOnly {
			return spec, fmt.Errorf("target[%d]: decisiveOnly requires settleOnly", i)
		}
		if _, err := parseOctalMode(target.Mode); err != nil {
			return spec, fmt.Errorf("target[%d].mode %q: %w", i, target.Mode, err)
		}
		if strings.TrimSpace(target.User) == "" {
			return spec, fmt.Errorf("target[%d].user must be non-empty", i)
		}
		prefix := target.Path + "/"
		for j, parent := range target.MountParents {
			if err := validateCanonicalContainerPath(parent); err != nil {
				return spec, fmt.Errorf("target[%d].mountParents[%d] %q: %w", i, j, parent, err)
			}
			if !strings.HasPrefix(parent, prefix) {
				return spec, fmt.Errorf("target[%d].mountParents[%d] %q is not strictly below %q", i, j, parent, target.Path)
			}
		}
		if target.SettleMarker != "" {
			if err := validateSettleMarker(target.SettleMarker); err != nil {
				return spec, fmt.Errorf("target[%d].settleMarker %q: %w", i, target.SettleMarker, err)
			}
		}
	}
	return spec, nil
}

func validateSettleMarker(name string) error {
	if !strings.HasPrefix(name, settleMarkerPrefix) || len(name) <= len(settleMarkerPrefix) || len(name) > 64 {
		return errors.New("must start with .lando-volinit- and be at most 64 bytes")
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-') {
			return errors.New("contains invalid filename character")
		}
	}
	return nil
}

func validateCanonicalContainerPath(p string) error {
	if p == "" || !strings.HasPrefix(p, "/") || p == "/" {
		return errors.New("must be a non-root absolute POSIX path")
	}
	if strings.ContainsRune(p, 0) {
		return errors.New("must not contain NUL bytes")
	}
	if path.Clean(p) != p {
		return errors.New("must be a canonical POSIX path")
	}
	return nil
}

func parseOctalMode(raw string) (uint32, error) {
	if len(raw) < 3 || len(raw) > 4 {
		return 0, errors.New("must be a 3- or 4-digit octal mode")
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '7' {
			return 0, errors.New("must contain only octal digits")
		}
	}
	parsed, err := strconv.ParseUint(raw, 8, 32)
	if err != nil || parsed > 0o7777 {
		return 0, errors.New("mode out of range 0000..7777")
	}
	return uint32(parsed), nil
}

func parseDecimalID(raw string) (uint32, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	parsed, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || parsed > maxContainerID {
		return 0, false
	}
	return uint32(parsed), true
}

func readPasswd(filePath string) ([]passwdEntry, bool, error) {
	data, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	var entries []passwdEntry
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 4 {
			continue
		}
		uid, okUID := parseDecimalID(fields[2])
		gid, okGID := parseDecimalID(fields[3])
		if !okUID || !okGID {
			continue
		}
		entries = append(entries, passwdEntry{name: fields[0], uid: uid, gid: gid})
	}
	return entries, true, nil
}

func readGroup(filePath string) ([]groupEntry, bool, error) {
	data, err := os.ReadFile(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	var entries []groupEntry
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Split(line, ":")
		if len(fields) < 3 {
			continue
		}
		gid, ok := parseDecimalID(fields[2])
		if !ok {
			continue
		}
		entries = append(entries, groupEntry{name: fields[0], gid: gid})
	}
	return entries, true, nil
}

func resolveVolumeOwner(spec string, passwdPath string, groupPath string) (int, int, error) {
	if spec == "" || strings.ContainsAny(spec, " \t\r\n") {
		return 0, 0, fmt.Errorf("invalid user specification %q", spec)
	}
	userPart, groupPart, hasGroup := strings.Cut(spec, ":")
	if userPart == "" || (hasGroup && strings.Contains(groupPart, ":")) {
		return 0, 0, fmt.Errorf("invalid user specification %q", spec)
	}

	passwdEntries, hasPasswd, err := readPasswd(passwdPath)
	if err != nil {
		return 0, 0, fmt.Errorf("reading %s: %w", passwdPath, err)
	}

	var uid uint32
	var gid uint32
	if numericUID, ok := parseDecimalID(userPart); ok {
		uid = numericUID
		gid = 0
		for _, entry := range passwdEntries {
			if entry.uid == uid {
				gid = entry.gid
				break
			}
		}
	} else {
		if !hasPasswd {
			return 0, 0, fmt.Errorf("cannot resolve user %q: %s does not exist", userPart, passwdPath)
		}
		found := false
		for _, entry := range passwdEntries {
			if entry.name == userPart {
				uid = entry.uid
				gid = entry.gid
				found = true
				break
			}
		}
		if !found {
			return 0, 0, fmt.Errorf("user %q not found in %s", userPart, passwdPath)
		}
	}

	if hasGroup && groupPart != "" {
		if numericGID, ok := parseDecimalID(groupPart); ok {
			gid = numericGID
		} else {
			groupEntries, hasGroupFile, err := readGroup(groupPath)
			if err != nil {
				return 0, 0, fmt.Errorf("reading %s: %w", groupPath, err)
			}
			if !hasGroupFile {
				return 0, 0, fmt.Errorf("cannot resolve group %q: %s does not exist", groupPart, groupPath)
			}
			found := false
			for _, entry := range groupEntries {
				if entry.name == groupPart {
					gid = entry.gid
					found = true
					break
				}
			}
			if !found {
				return 0, 0, fmt.Errorf("group %q not found in %s", groupPart, groupPath)
			}
		}
	}

	return int(uid), int(gid), nil
}

func fstatatNoFollow(dirFD int, name string, st *syscall.Stat_t) error {
	ptr, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := syscall.Syscall6(
		sysFstatat,
		uintptr(dirFD),
		uintptr(unsafe.Pointer(ptr)),
		uintptr(unsafe.Pointer(st)),
		uintptr(atSymlinkNoFollow),
		0,
		0,
	)
	if errno != 0 {
		return errno
	}
	return nil
}

func openRootDirNoFollow(targetPath string) (int, syscall.Stat_t, error) {
	var st syscall.Stat_t
	fd, err := syscall.Open(targetPath, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
			return -1, st, errors.New("target is not a real directory")
		}
		return -1, st, fmt.Errorf("open root: %w", err)
	}
	if err := syscall.Fstat(fd, &st); err != nil {
		_ = syscall.Close(fd)
		return -1, st, fmt.Errorf("stat root: %w", err)
	}
	if (st.Mode & syscall.S_IFMT) != syscall.S_IFDIR {
		_ = syscall.Close(fd)
		return -1, st, errors.New("target is not a real directory")
	}
	return fd, st, nil
}

func readDirNamesFD(dirFD int, limit int) ([]string, error) {
	dupFD, err := syscall.Dup(dirFD)
	if err != nil {
		return nil, err
	}
	syscall.CloseOnExec(dupFD)
	if _, err := syscall.Seek(dupFD, 0, io.SeekStart); err != nil {
		_ = syscall.Close(dupFD)
		return nil, err
	}
	f := os.NewFile(uintptr(dupFD), "")
	defer f.Close()
	names, err := f.Readdirnames(limit)
	if errors.Is(err, io.EOF) {
		return nil, nil
	}
	return names, err
}

func fchownIfNeeded(
	fd int,
	st syscall.Stat_t,
	displayPath string,
	uid int,
	gid int,
	ops volumeRootOps,
) (bool, error) {
	if st.Uid == uint32(uid) && st.Gid == uint32(gid) {
		return false, nil
	}
	if err := ops.fchown(fd, displayPath, uid, gid); err != nil {
		return false, err
	}
	return true, nil
}

func fchmodIfNeeded(fd int, st syscall.Stat_t, mode uint32, chowned bool) error {
	if (st.Mode&0o7777) == mode && (!chowned || (mode&0o7000) == 0) {
		return nil
	}
	return syscall.Fchmod(fd, mode)
}

type resolvedVolumeTarget struct {
	target    volumeRootTarget
	uid       int
	gid       int
	mode      uint32
	hasMarker bool
}

func staleMarkerPrefix(marker string) (string, bool) {
	if !strings.HasPrefix(marker, settleMarkerPrefix) {
		return "", false
	}
	rest := strings.TrimPrefix(marker, settleMarkerPrefix)
	gen, run, ok := strings.Cut(rest, "-")
	if !ok || gen == "" || run == "" || strings.Contains(run, "-") {
		return "", false
	}
	return settleMarkerPrefix + gen + "-", true
}

func cleanupStaleSettleMarkers(rootFD int, rootDev uint64, target volumeRootTarget) error {
	prefix, ok := staleMarkerPrefix(target.SettleMarker)
	if !ok {
		return nil
	}
	names, err := readDirNamesFD(rootFD, -1)
	if err != nil {
		return fmt.Errorf("read root for stale settle markers: %w", err)
	}
	for _, name := range names {
		if name == target.SettleMarker || !strings.HasPrefix(name, prefix) {
			continue
		}
		var st syscall.Stat_t
		if err := fstatatNoFollow(rootFD, name, &st); err != nil {
			if errors.Is(err, syscall.ENOENT) {
				continue
			}
			return fmt.Errorf("stat stale settle marker %q: %w", name, err)
		}
		if (st.Mode&syscall.S_IFMT) != syscall.S_IFREG || st.Dev != rootDev {
			continue
		}
		if err := syscall.Unlinkat(rootFD, name); err != nil && !errors.Is(err, syscall.ENOENT) {
			return fmt.Errorf("remove stale settle marker %q: %w", name, err)
		}
	}
	return nil
}

func writeSettleMarker(targetPath string, markerName string) error {
	rootFD, _, err := openRootDirNoFollow(targetPath)
	if err != nil {
		return err
	}
	defer syscall.Close(rootFD)

	markerFD, err := syscall.Openat(
		rootFD,
		markerName,
		syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,
		0o600,
	)
	if err != nil {
		return fmt.Errorf("create settle marker: %w", err)
	}
	_ = syscall.Close(markerFD)
	return nil
}

// removeSettleMarkers is best effort, so a failing run does not leave its markers behind.
func removeSettleMarkers(targets []volumeRootTarget) {
	for _, target := range targets {
		if rootFD, _, err := openRootDirNoFollow(target.Path); err == nil {
			_ = syscall.Unlinkat(rootFD, target.SettleMarker)
			_ = syscall.Close(rootFD)
		}
	}
}

func executeVolumeRootInit(spec volumeRootInitSpec, ops volumeRootOps) (bool, error) {
	resolved := make([]resolvedVolumeTarget, len(spec.Targets))
	isSettlePass := false

	for i, target := range spec.Targets {
		var uid, gid int
		var mode uint32
		if !target.SettleOnly {
			var err error
			uid, gid, err = resolveVolumeOwner(target.User, ops.passwdPath, ops.groupPath)
			if err != nil {
				return false, fmt.Errorf("%s: %w", target.Path, err)
			}
			mode, err = parseOctalMode(target.Mode)
			if err != nil {
				return false, fmt.Errorf("%s: %w", target.Path, err)
			}
		}
		hasMarker := false
		if target.SettleMarker != "" {
			rootFD, _, err := openRootDirNoFollow(target.Path)
			if err != nil {
				return false, fmt.Errorf("%s: %w", target.Path, err)
			}
			var markerStat syscall.Stat_t
			statErr := fstatatNoFollow(rootFD, target.SettleMarker, &markerStat)
			_ = syscall.Close(rootFD)
			if statErr == nil {
				hasMarker = true
				isSettlePass = true
			} else if !errors.Is(statErr, syscall.ENOENT) {
				return false, fmt.Errorf("%s: stat settle marker: %w", target.Path, statErr)
			}
		}
		resolved[i] = resolvedVolumeTarget{
			target:    target,
			uid:       uid,
			gid:       gid,
			mode:      mode,
			hasMarker: hasMarker,
		}
	}

	// Pass 2 (libpod empty-volume settlement): each container attempt supplies a
	// fresh per-run marker and only writes markers in Phase 2 after every target
	// in the batch completed Phase 1, so seeing this run's exact marker guarantees
	// unmarked batch targets are already initialized.
	if isSettlePass {
		for _, item := range resolved {
			if !item.hasMarker {
				continue
			}
			if err := finishSettledTarget(item.target, item.uid, item.gid, item.mode, ops); err != nil {
				return false, fmt.Errorf("%s: %w", item.target.Path, err)
			}
		}
		return false, nil
	}

	// Phase 1: initialize every target in the batch before writing any settle
	// markers so a later target failure never leaves an earlier target marked.
	var emptyTargets []volumeRootTarget
	for _, item := range resolved {
		targetNeedsSettle, err := applyVolumeRootTarget(item.target, item.uid, item.gid, item.mode, ops)
		if err != nil {
			return false, fmt.Errorf("%s: %w", item.target.Path, err)
		}
		if targetNeedsSettle {
			emptyTargets = append(emptyTargets, item.target)
		}
	}

	// Phase 2: write settle markers only after every target succeeded Phase 1.
	for _, target := range emptyTargets {
		if err := writeSettleMarker(target.Path, target.SettleMarker); err != nil {
			return false, fmt.Errorf("%s: %w", target.Path, err)
		}
	}
	return len(emptyTargets) > 0, nil
}

func finishSettledTarget(
	target volumeRootTarget,
	uid int,
	gid int,
	mode uint32,
	ops volumeRootOps,
) error {
	rootFD, rootStat, err := openRootDirNoFollow(target.Path)
	if err != nil {
		return err
	}
	defer syscall.Close(rootFD)
	rootDev := rootStat.Dev

	markerPath := target.Path + "/" + target.SettleMarker
	var markerStat syscall.Stat_t
	if err := fstatatNoFollow(rootFD, target.SettleMarker, &markerStat); err != nil {
		return fmt.Errorf("stat settle marker: %w", err)
	}
	if (markerStat.Mode & syscall.S_IFMT) != syscall.S_IFREG {
		return fmt.Errorf("settle marker %q is not a regular file", markerPath)
	}
	if markerStat.Dev != rootDev {
		return fmt.Errorf("settle marker %q crosses filesystem boundary", markerPath)
	}
	if err := syscall.Unlinkat(rootFD, target.SettleMarker); err != nil {
		return fmt.Errorf("remove settle marker: %w", err)
	}
	if target.SettleOnly {
		return nil
	}
	chowned, err := fchownIfNeeded(rootFD, rootStat, target.Path, uid, gid, ops)
	if err != nil {
		return fmt.Errorf("chown root: %w", err)
	}
	if err := fchmodIfNeeded(rootFD, rootStat, mode, chowned); err != nil {
		return fmt.Errorf("chmod root: %w", err)
	}
	return nil
}

func applyVolumeRootTarget(
	target volumeRootTarget,
	uid int,
	gid int,
	mode uint32,
	ops volumeRootOps,
) (bool, error) {
	rootFD, rootStat, err := openRootDirNoFollow(target.Path)
	if err != nil {
		return false, err
	}
	defer syscall.Close(rootFD)
	rootDev := rootStat.Dev

	if target.SettleMarker != "" {
		if err := cleanupStaleSettleMarkers(rootFD, rootDev, target); err != nil {
			return false, err
		}
	}

	if !target.SettleOnly {
		// Preserve target group/other access bits on created mount parents while
		// stripping special bits and keeping owner rwx for nested segment creation.
		parentMode := (mode & 0o0777) | 0o700
		for _, parent := range target.MountParents {
			if err := ensureMountParentFD(rootFD, target.Path, parent, rootDev, uid, gid, parentMode, ops); err != nil {
				return false, err
			}
		}

		if target.Recursive {
			if err := chownTreeSameDevFD(rootFD, target.Path, rootDev, uid, gid, ops); err != nil {
				return false, err
			}
		}

		chowned, err := fchownIfNeeded(rootFD, rootStat, target.Path, uid, gid, ops)
		if err != nil {
			return false, fmt.Errorf("chown root: %w", err)
		}
		if err := fchmodIfNeeded(rootFD, rootStat, mode, chowned); err != nil {
			return false, fmt.Errorf("chmod root: %w", err)
		}
	}

	if target.SettleMarker != "" {
		entries, err := readDirNamesFD(rootFD, 1)
		if err != nil {
			return false, fmt.Errorf("read root after init: %w", err)
		}
		if len(entries) == 0 && target.DecisiveOnly && !decisiveRoot(rootStat, os.Geteuid(), processGroups()) {
			return false, errIndecisiveRoot
		}
		return len(entries) == 0, nil
	}

	return false, nil
}

func processGroups() []int {
	groups, err := os.Getgroups()
	if err != nil {
		groups = nil
	}
	return append(groups, os.Getegid())
}

// decisiveRoot reports whether an empty root's owner or mode already serves someone
// other than root: a non-root owner, everyone, or this non-root user's group.
func decisiveRoot(st syscall.Stat_t, euid int, groups []int) bool {
	if st.Uid != 0 || st.Mode&0o002 != 0 {
		return true
	}
	if euid == 0 || st.Mode&0o020 == 0 {
		return false
	}
	for _, gid := range groups {
		if uint32(gid) == st.Gid {
			return true
		}
	}
	return false
}

func ensureMountParentFD(
	rootFD int,
	root string,
	parent string,
	rootDev uint64,
	uid int,
	gid int,
	parentMode uint32,
	ops volumeRootOps,
) error {
	rel := strings.TrimPrefix(parent, root+"/")
	if rel == parent || rel == "" {
		return fmt.Errorf("mount parent %q is outside %q", parent, root)
	}
	curFD := rootFD
	closeCur := false
	defer func() {
		if closeCur {
			_ = syscall.Close(curFD)
		}
	}()

	curPath := root
	for _, seg := range strings.Split(rel, "/") {
		curPath = curPath + "/" + seg
		created := false
		nextFD, err := syscall.Openat(
			curFD,
			seg,
			syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,
			0,
		)
		if err != nil {
			if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
				return fmt.Errorf("mount parent %q exists and is not a directory", curPath)
			}
			if !errors.Is(err, syscall.ENOENT) {
				return fmt.Errorf("open mount parent %q: %w", curPath, err)
			}
			if err := syscall.Mkdirat(curFD, seg, parentMode); err != nil {
				if !errors.Is(err, syscall.EEXIST) {
					return fmt.Errorf("mkdir mount parent %q: %w", curPath, err)
				}
			} else {
				created = true
			}
			nextFD, err = syscall.Openat(
				curFD,
				seg,
				syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,
				0,
			)
			if err != nil {
				if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
					return fmt.Errorf("mount parent %q exists and is not a directory", curPath)
				}
				return fmt.Errorf("open mount parent %q: %w", curPath, err)
			}
		}

		var st syscall.Stat_t
		if err := syscall.Fstat(nextFD, &st); err != nil {
			_ = syscall.Close(nextFD)
			return fmt.Errorf("stat mount parent %q: %w", curPath, err)
		}
		if (st.Mode & syscall.S_IFMT) != syscall.S_IFDIR {
			_ = syscall.Close(nextFD)
			return fmt.Errorf("mount parent %q exists and is not a directory", curPath)
		}
		if st.Dev != rootDev {
			_ = syscall.Close(nextFD)
			return fmt.Errorf("mount parent %q crosses filesystem boundary", curPath)
		}
		if created {
			chowned, err := fchownIfNeeded(nextFD, st, curPath, uid, gid, ops)
			if err != nil {
				_ = syscall.Close(nextFD)
				return fmt.Errorf("chown mount parent %q: %w", curPath, err)
			}
			if err := fchmodIfNeeded(nextFD, st, parentMode, chowned); err != nil {
				_ = syscall.Close(nextFD)
				return fmt.Errorf("chmod mount parent %q: %w", curPath, err)
			}
		}

		if closeCur {
			_ = syscall.Close(curFD)
		}
		curFD = nextFD
		closeCur = true
	}
	return nil
}

func chownTreeSameDevFD(
	dirFD int,
	dirPath string,
	rootDev uint64,
	uid int,
	gid int,
	ops volumeRootOps,
) error {
	names, err := readDirNamesFD(dirFD, -1)
	if err != nil {
		return fmt.Errorf("read directory %q: %w", dirPath, err)
	}
	for _, name := range names {
		childPath := dirPath + "/" + name
		var st syscall.Stat_t
		if err := fstatatNoFollow(dirFD, name, &st); err != nil {
			return fmt.Errorf("stat %q: %w", childPath, err)
		}
		if st.Dev != rootDev {
			continue
		}
		if (st.Mode & syscall.S_IFMT) == syscall.S_IFDIR {
			childFD, err := syscall.Openat(
				dirFD,
				name,
				syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,
				0,
			)
			if err != nil {
				return fmt.Errorf("open %q: %w", childPath, err)
			}
			var childStat syscall.Stat_t
			if err := syscall.Fstat(childFD, &childStat); err != nil {
				_ = syscall.Close(childFD)
				return fmt.Errorf("stat %q: %w", childPath, err)
			}
			if childStat.Dev != rootDev {
				_ = syscall.Close(childFD)
				continue
			}
			if _, err := fchownIfNeeded(childFD, childStat, childPath, uid, gid, ops); err != nil {
				_ = syscall.Close(childFD)
				return fmt.Errorf("chown %q: %w", childPath, err)
			}
			err = chownTreeSameDevFD(childFD, childPath, rootDev, uid, gid, ops)
			_ = syscall.Close(childFD)
			if err != nil {
				return err
			}
			continue
		}
		if st.Uid == uint32(uid) && st.Gid == uint32(gid) {
			continue
		}
		if err := ops.fchownat(dirFD, name, childPath, uid, gid); err != nil {
			return fmt.Errorf("chown %q: %w", childPath, err)
		}
	}
	return nil
}
