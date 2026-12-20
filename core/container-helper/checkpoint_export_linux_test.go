//go:build linux

package main

import (
	"bufio"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckpointExportPeer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoint")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	uid, gid := uint32(os.Geteuid()), uint32(os.Getegid())
	for _, conn := range []*net.UnixConn{client, server} {
		if !exportPeer(conn, uid, gid) || exportPeer(conn, uid+1, gid) || exportPeer(conn, uid, gid+1) {
			t.Fatal("peer did not require the exact kernel UID and GID")
		}
	}
}

func TestCheckpointExportPayload(t *testing.T) {
	entry := exportPayloadEntry{Kind: "file", Path: "README.md", Mode: 0644, Bytes: []byte("approved")}
	directory := exportPayloadEntry{Kind: "directory", Path: "empty", Mode: 0750}
	if !exportValidateEntries([]exportPayloadEntry{entry, directory}) {
		t.Fatal("approved scope was rejected")
	}
	for _, bad := range []exportPayloadEntry{
		{Kind: "file", Path: "../README.md", Mode: 0644, Bytes: []byte("fixture")},
		{Kind: "file", Path: "README.md", Mode: 0600, Bytes: []byte("fixture")},
		{Kind: "directory", Path: "empty", Mode: 0777},
		{Kind: "directory", Path: "empty", Mode: 0750, Bytes: []byte("fixture")},
		{Kind: "file", Path: "README.md", Mode: 0644, Bytes: make([]byte, exportByteLimit+1)},
	} {
		if exportValidateEntries([]exportPayloadEntry{bad}) {
			t.Fatalf("accepted invalid entry: %s mode %o", bad.Path, bad.Mode)
		}
	}
	var value map[string]string
	if exportReadFrame(bufio.NewReader(strings.NewReader("{\"value\":\"fixture\"}\n")), 4, &value) == nil {
		t.Fatal("accepted oversized frame")
	}
}
