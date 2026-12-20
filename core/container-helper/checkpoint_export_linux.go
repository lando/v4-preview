//go:build linux

package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

const (
	exportPolicy    = "/etc/lando/checkpoint-export.json"
	exportRoot      = "/run/lando-checkpoint"
	exportSocket    = exportRoot + "/socket/broker.sock"
	exportStore     = exportRoot + "/managed"
	exportParent    = exportStore + "/exports"
	exportPrivate   = exportStore + "/state"
	exportWireLimit = 12 * 1024 * 1024
	exportByteLimit = 8 * 1024 * 1024
)

var (
	exportName      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	exportDocument  = regexp.MustCompile(`^(README|LICENSE|CHANGELOG)(\.md|\.txt)?$`)
	exportDirectory = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	exportRunID     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	exportTree      = regexp.MustCompile(`^[0-9a-f]{40}$`)
	errExport       = errors.New("checkpoint export admission or publication failed")
)

type exportIdentities struct {
	BrokerUID uint32 `json:"brokerUid"`
	ClientUID uint32 `json:"clientUid"`
	ReaderGID uint32 `json:"readerGid"`
}

type exportIntent struct {
	Folder   string `json:"folder"`
	RunID    string `json:"runId"`
	Revision uint64 `json:"revision"`
	Tree     string `json:"tree"`
}

type exportPayloadEntry struct {
	Kind  string `json:"kind"`
	Path  string `json:"path"`
	Mode  uint32 `json:"mode"`
	Bytes []byte `json:"bytes,omitempty"`
}

type exportReply struct {
	Kind         string `json:"kind"`
	Location     string `json:"location,omitempty"`
	RunID        string `json:"runId,omitempty"`
	Revision     uint64 `json:"revision"`
	Tree         string `json:"tree,omitempty"`
	Device       string `json:"device,omitempty"`
	Inode        string `json:"inode,omitempty"`
	OutputDevice string `json:"outputDevice,omitempty"`
	OutputInode  string `json:"outputInode,omitempty"`
	OutputChange string `json:"outputChange,omitempty"`
}

func exportReadFrame(reader *bufio.Reader, limit int, target any) error {
	var result []byte
	for {
		part, more, err := reader.ReadLine()
		if err != nil || len(result)+len(part) > limit {
			return errExport
		}
		result = append(result, part...)
		if !more {
			break
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(result))
	decoder.DisallowUnknownFields()
	if decoder.Decode(target) != nil {
		return errExport
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errExport
	}
	return nil
}

func exportDir(path string, owner uint32) (syscall.Stat_t, error) {
	var stat syscall.Stat_t
	if err := syscall.Lstat(path, &stat); err != nil || stat.Uid != owner ||
		stat.Mode&syscall.S_IFMT != syscall.S_IFDIR || stat.Mode&0022 != 0 {
		return stat, errExport
	}
	return stat, nil
}

func exportRootOwned(path string) error {
	for {
		if _, err := exportDir(path, 0); err != nil {
			return err
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path = parent
	}
}

func exportReadPolicy() (exportIdentities, error) {
	var p exportIdentities
	if exportRootOwned(filepath.Dir(exportPolicy)) != nil {
		return p, errExport
	}
	f, err := os.OpenFile(exportPolicy, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return p, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Uid != 0 ||
		info.Mode().Perm()&0022 != 0 || info.Size() > 1024 {
		return p, errExport
	}
	decoder := json.NewDecoder(io.LimitReader(f, 1025))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&p) != nil || p.BrokerUID == 0 || p.ClientUID == 0 || p.ReaderGID == 0 || p.BrokerUID == p.ClientUID {
		return p, errExport
	}
	if _, err = decoder.Token(); !errors.Is(err, io.EOF) {
		return p, errExport
	}
	return p, nil
}

func exportPeer(conn *net.UnixConn, uid, gid uint32) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	var identity *syscall.Ucred
	var failed error
	if err = raw.Control(func(fd uintptr) {
		identity, failed = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil || failed != nil {
		return false
	}
	return identity != nil && identity.Uid == uid && identity.Gid == gid
}

func exportLayout(p exportIdentities, readOnly bool) (syscall.Stat_t, error) {
	var empty syscall.Stat_t
	if exportRootOwned(exportRoot) != nil {
		return empty, errExport
	}
	if socketDir, err := exportDir(filepath.Dir(exportSocket), p.BrokerUID); err != nil || socketDir.Gid != p.ReaderGID {
		return empty, errExport
	}
	store, err := exportDir(exportStore, p.BrokerUID)
	if err != nil {
		return empty, err
	}
	parent, err := exportDir(exportParent, p.BrokerUID)
	if err != nil || parent.Dev != store.Dev ||
		store.Gid != p.ReaderGID || parent.Gid != p.ReaderGID ||
		store.Mode&0050 != 0050 || parent.Mode&0050 != 0050 {
		return empty, errExport
	}
	var filesystem syscall.Statfs_t
	if syscall.Statfs(exportParent, &filesystem) != nil || (filesystem.Flags&1 != 0) != readOnly {
		return empty, errExport
	}
	if !readOnly {
		state, err := exportDir(exportPrivate, p.BrokerUID)
		if err != nil || state.Mode&0777 != 0700 || state.Dev != parent.Dev || state.Gid != p.ReaderGID {
			return empty, errExport
		}
	}
	return parent, nil
}

func (r exportIntent) valid() bool {
	return exportName.MatchString(r.Folder) && exportRunID.MatchString(r.RunID) && exportTree.MatchString(r.Tree) && r.Revision <= (1<<53)-1
}
func (r exportIntent) result(kind string, directory syscall.Stat_t) exportReply {
	return exportReply{
		Kind: kind, Location: filepath.Join(exportParent, r.Folder), RunID: r.RunID,
		Revision: r.Revision, Tree: r.Tree, Device: fmt.Sprint(directory.Dev), Inode: fmt.Sprint(directory.Ino),
	}
}

func (r exportReply) bindOutput(output syscall.Stat_t) exportReply {
	r.OutputDevice = fmt.Sprint(output.Dev)
	r.OutputInode = fmt.Sprint(output.Ino)
	r.OutputChange = fmt.Sprintf("%d:%d", output.Ctim.Sec, output.Ctim.Nsec)
	return r
}

func exportSyncDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func exportCreate(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = f.Chmod(mode); err != nil {
		return err
	}
	if _, err = f.Write(data); err != nil {
		return err
	}
	return f.Sync()
}

func exportExisting(r exportIntent, dir syscall.Stat_t) exportReply {
	marker := filepath.Join(exportPrivate, r.Folder)
	result := r.result("ready", dir)
	f, err := os.OpenFile(marker+".receipt", os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err == nil {
		defer f.Close()
		var receipt exportReply
		if exportReadFrame(bufio.NewReader(f), 1024, &receipt) == nil {
			recorded := exportIntent{r.Folder, receipt.RunID, receipt.Revision, receipt.Tree}
			expected := recorded.result("published", dir)
			if recorded.valid() && receipt.Location == expected.Location {
				if output, err := exportDir(expected.Location, dir.Uid); err == nil && receipt == expected.bindOutput(output) {
					if recorded != r {
						return r.result("occupied", dir)
					}
					if exportSyncDir(exportParent) == nil && f.Sync() == nil && exportSyncDir(exportPrivate) == nil {
						return receipt
					}
				}
			}
		}
		result.Kind = "unconfirmed"
		return result
	}
	for i, path := range []string{marker + ".receipt", marker + ".intent", result.Location} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			result.Kind = "unconfirmed"
			if i == 2 && err == nil {
				result.Kind = "occupied"
			}
			return result
		}
	}
	return result
}

func exportValidateEntries(entries []exportPayloadEntry) bool {
	if len(entries) == 0 || len(entries) > 128 {
		return false
	}
	total := 0
	names := make(map[string]bool)
	for _, entry := range entries {
		if names[entry.Path] {
			return false
		}
		names[entry.Path] = true
		switch entry.Kind {
		case "file":
			if !exportDocument.MatchString(entry.Path) || entry.Mode != 0644 || entry.Bytes == nil {
				return false
			}
		case "directory":
			if !exportDirectory.MatchString(entry.Path) ||
				entry.Mode&^0777 != 0 || entry.Mode&0022 != 0 || entry.Mode&0050 != 0050 || entry.Bytes != nil {
				return false
			}
		default:
			return false
		}
		total += len(entry.Bytes)
		if total > exportByteLimit {
			return false
		}
	}
	return true
}

// Git object IDs bind the broker's input to the retained tree supplied by the client.
func exportGitObject(kind string, contents []byte) []byte {
	hash := sha1.New()
	_, _ = fmt.Fprintf(hash, "%s %d\x00", kind, len(contents))
	_, _ = hash.Write(contents)
	return hash.Sum(nil)
}

func exportMatchesTree(entries []exportPayloadEntry, expected string) bool {
	ordered := append([]exportPayloadEntry(nil), entries...)
	sortKey := func(entry exportPayloadEntry) string {
		if entry.Kind == "directory" {
			return entry.Path + "/"
		}
		return entry.Path
	}
	sort.Slice(ordered, func(i, j int) bool { return sortKey(ordered[i]) < sortKey(ordered[j]) })
	var tree bytes.Buffer
	for _, entry := range ordered {
		if entry.Kind == "directory" {
			fmt.Fprintf(&tree, "40000 %s\x00", entry.Path)
			tree.Write(exportGitObject("tree", nil))
		} else {
			fmt.Fprintf(&tree, "100644 %s\x00", entry.Path)
			tree.Write(exportGitObject("blob", entry.Bytes))
		}
	}
	return hex.EncodeToString(exportGitObject("tree", tree.Bytes())) == expected
}

func exportPublish(r exportIntent, dir syscall.Stat_t, entries []exportPayloadEntry) exportReply {
	result := r.result("unconfirmed", dir)
	if !exportValidateEntries(entries) || !exportMatchesTree(entries, r.Tree) {
		return r.result("refused", dir)
	}
	marker := filepath.Join(exportPrivate, r.Folder)
	intent, err := json.Marshal(r)
	if err != nil || exportCreate(marker+".intent", intent, 0600) != nil || exportSyncDir(exportPrivate) != nil {
		return result
	}
	stage, err := os.MkdirTemp(exportPrivate, "stage-")
	if err != nil {
		return result
	}
	for _, entry := range entries {
		path := filepath.Join(stage, entry.Path)
		mode := os.FileMode(entry.Mode)
		switch entry.Kind {
		case "file":
			err = exportCreate(path, entry.Bytes, mode)
		case "directory":
			err = os.Mkdir(path, 0700)
			if err == nil {
				err = os.Chmod(path, mode)
			}
			if err == nil {
				err = exportSyncDir(path)
			}
		}
		if err != nil {
			return result
		}
	}
	if os.Chmod(stage, 0755) != nil || exportSyncDir(stage) != nil || exportSyncDir(exportPrivate) != nil {
		return result
	}
	if err = renameNoReplace(stage, result.Location); err != nil {
		if errors.Is(err, syscall.EEXIST) {
			result.Kind = "occupied"
		}
		return result
	}
	if exportSyncDir(exportParent) != nil || exportSyncDir(exportPrivate) != nil {
		return result
	}
	output, err := exportDir(result.Location, dir.Uid)
	if err != nil {
		return result
	}
	receipt := r.result("published", dir).bindOutput(output)
	data, err := json.Marshal(receipt)
	if err != nil {
		return result
	}
	// A receipt becomes visible only once its complete contents have been synced.
	temp := marker + ".pending-receipt"
	if exportCreate(temp, append(data, '\n'), 0600) != nil ||
		renameNoReplace(temp, marker+".receipt") != nil || exportSyncDir(exportPrivate) != nil {
		return result
	}
	return receipt
}

func exportServeRequest(conn *net.UnixConn, policy exportIdentities) {
	defer conn.Close()
	if !exportPeer(conn, policy.ClientUID, policy.ReaderGID) {
		return
	}
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	reader := bufio.NewReader(conn)
	var intent exportIntent
	if exportReadFrame(reader, 1024, &intent) != nil || !intent.valid() {
		return
	}
	dir, err := exportLayout(policy, false)
	if err != nil {
		return
	}
	out := json.NewEncoder(conn)
	result := exportExisting(intent, dir)
	if out.Encode(result) != nil || result.Kind != "ready" {
		return
	}
	var entries []exportPayloadEntry
	if exportReadFrame(reader, exportWireLimit, &entries) != nil {
		return
	}
	_ = out.Encode(exportPublish(intent, dir, entries))
}

func exportServe(policy exportIdentities) error {
	if uint32(os.Geteuid()) != policy.BrokerUID || uint32(os.Getegid()) != policy.ReaderGID {
		return errExport
	}
	if _, err := exportLayout(policy, false); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(filepath.Dir(exportSocket), "broker.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errExport
	}
	var stale syscall.Stat_t
	if err = syscall.Lstat(exportSocket, &stale); err == nil {
		if stale.Uid != policy.BrokerUID || stale.Mode&syscall.S_IFMT != syscall.S_IFSOCK {
			return errExport
		}
		if err = os.Remove(exportSocket); err != nil {
			return err
		}
	} else if !errors.Is(err, syscall.ENOENT) {
		return err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: exportSocket, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	if err = os.Chmod(exportSocket, 0660); err != nil {
		return err
	}
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			return err
		}
		exportServeRequest(conn, policy)
	}
}

func exportClient(policy exportIdentities, streams helperIO) error {
	if uint32(os.Geteuid()) != policy.ClientUID || uint32(os.Getegid()) != policy.ReaderGID {
		return errExport
	}
	dir, err := exportLayout(policy, true)
	if err != nil {
		return err
	}
	var endpoint syscall.Stat_t
	if syscall.Lstat(exportSocket, &endpoint) != nil || endpoint.Mode&syscall.S_IFMT != syscall.S_IFSOCK ||
		endpoint.Uid != policy.BrokerUID || endpoint.Gid != policy.ReaderGID || endpoint.Mode&0777 != 0660 {
		return errExport
	}
	connRaw, err := net.DialTimeout("unix", exportSocket, 3*time.Second)
	if err != nil {
		return err
	}
	defer connRaw.Close()
	conn := connRaw.(*net.UnixConn)
	if !exportPeer(conn, policy.BrokerUID, policy.ReaderGID) {
		return errExport
	}
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	input := bufio.NewReader(streams.stdin)
	var intent exportIntent
	if exportReadFrame(input, 1024, &intent) != nil || !intent.valid() {
		return errExport
	}
	out := json.NewEncoder(conn)
	if out.Encode(intent) != nil {
		return errExport
	}
	reader := bufio.NewReader(conn)
	readResult := func(allowReady bool) (exportReply, error) {
		var result exportReply
		if exportReadFrame(reader, 1024, &result) != nil {
			return result, errExport
		}
		expected := intent.result(result.Kind, dir)
		switch result.Kind {
		case "ready":
			if allowReady && result == expected {
				return result, nil
			}
		case "published":
			output, err := exportReadableResult(expected.Location, policy)
			if err == nil && result == expected.bindOutput(output) {
				return result, nil
			}
			return intent.result("unconfirmed", dir), nil
		case "refused", "occupied", "unconfirmed":
			if result == expected {
				return result, nil
			}
		}
		return result, errExport
	}
	result, err := readResult(true)
	if err != nil {
		return err
	}
	reply := json.NewEncoder(streams.stdout)
	if err = reply.Encode(result); err != nil || result.Kind != "ready" {
		return err
	}
	var entries []exportPayloadEntry
	if exportReadFrame(input, exportWireLimit, &entries) != nil || !exportValidateEntries(entries) {
		return errExport
	}
	if out.Encode(entries) != nil {
		return errExport
	}
	result, err = readResult(false)
	if err != nil {
		return err
	}
	return reply.Encode(result)
}

func exportReadableResult(path string, policy exportIdentities) (syscall.Stat_t, error) {
	var output syscall.Stat_t
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return output, err
	}
	defer f.Close()
	if err = syscall.Fstat(int(f.Fd()), &output); err != nil {
		return output, err
	}
	if output.Uid != policy.BrokerUID || output.Mode&0022 != 0 {
		return output, errExport
	}
	return output, nil
}

func exportNoCapabilities() bool {
	data, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return false
	}
	for _, field := range []string{"CapPrm:", "CapEff:", "CapAmb:"} {
		zero := false
		for _, line := range strings.Split(string(data), "\n") {
			if name, value, ok := strings.Cut(line, "\t"); ok && name == field {
				zero = value == "0000000000000000"
				break
			}
		}
		if !zero {
			return false
		}
	}
	return true
}

func runCheckpointExport(command string, streams helperIO) int {
	policy, err := exportReadPolicy()
	if err == nil && !exportNoCapabilities() {
		err = errExport
	}
	if err == nil {
		if command == "checkpoint-export-serve" {
			err = exportServe(policy)
		} else {
			err = exportClient(policy, streams)
		}
	}
	if err != nil {
		fmt.Fprintln(streams.stderr, "Managed checkpoint writer unavailable or outcome unconfirmed.")
		return 1
	}
	return 0
}
