#!/usr/bin/env bash
# Offline Linux microbenchmark. The second binary accepts only this fixture's frame.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $(blood --version) == "blood 0.0.26 "* ]] || { echo 'Expected Blood 0.0.26' >&2; exit 1; }
stage=$(mktemp -d /tmp/lando-http.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
blood --frozen build probe.main --release -o "$stage/curl"

# Keep the real provider and probe logic. Swap the foreign service for a
# fixture layer in a disposable workspace, without changing production files.
mkdir "$stage/lib" "$stage/probe"
cp lib/*.blood "$stage/lib"
cp probe/main.blood "$stage/probe"
(
    cd "$stage"
    echo 'Workspace { toolchain: "0.0.26", members: ["lib","probe"] }' >workspace.blood
    echo 'Package { name: "provider", caps: [.Net] }' >lib/package.blood
    cat >probe/package.blood <<'PKG'
Package {
    name: "probe", entry: "probe.main", caps: [.Env, .Stdio, .Net]
    deps: [Dep { name: "provider", caps: [.Net] }]
}
PKG
    sed -i 's/pub extern service Transport/pub service Transport/;s/ = "lando_provider_get_v2"//' lib/engine.blood
    sed -i 's/provide { provider.Transport }/provide { std.sys.Net.Live, std.sys.Unix.Live, provider.Local }/' probe/main.blood
    cat >lib/frame.blood <<'BLOOD'
namespace provider

pub layer Local: Transport needs { std.sys.Unix, std.sys.Net } {
    fn get(socket: [u8], target: [u8], cancel: i32, mut out: [u8], mut size: [u64], mut minimum: [u8], mut maximum: [u8]) -> u64 {
        let path = std.bytes.to_str(socket) ?? return 5
        let route = std.bytes.to_str(target) ?? return 5
        if cancel != -1 || route != "/v1.43/info" || path != "__SOCKET__" { return 5 }
        let fd = std.sys.Unix.connect(path) ?? return 0
        let reply = try exchange(fd, route)
        if (try std.sys.Net.close(fd)).is_err() { return 0 }
        let text = match reply { .Ok(t) => t, .Err(_) => return 0 }
        let header = "HTTP/1.1 200 OK\r\nContent-Length: 26\r\n\r\n"
        if !text.starts_with(header) || text.len() != header.len() + 26 { return 0 }
        if out.len() < 26 || size.is_empty() { return 0 }
        for i in 0..26 { out[i] = text.byte(header.len() + i) }
        size[0] = 26
        200
    }
}

fn exchange(fd: std.os.Fd, route: str) -> str needs { std.sys.Net } fails { std.sys.IoError } {
    std.sys.Net.send(fd, "GET $route HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")?
    let response = std.bytes.Bytes.new()
    while response.len() < 256 {
        if std.sys.Net.recv_upto(fd, mut response, 256 - response.len())? == 0 { break }
    }
    response.to_str() ?? ""
}
BLOOD
    sed -i "s|__SOCKET__|$stage/peer|" lib/frame.blood
    blood --frozen build probe.main --release -o "$stage/native"
)
for binary in curl native; do python3 footprint.py "$stage/$binary"; done
python3 - "$stage" <<'PY'
import socket
import statistics
import subprocess
import sys
import time
from pathlib import Path

stage = Path(sys.argv[1])
path = str(stage / "peer")
frame = b'HTTP/1.1 200 OK\r\nContent-Length: 26\r\n\r\n{"ServerVersion":"28.1.0"}'
expected = b'{"providerId":"docker","version":"28.1.0"}\n'


def sample(binary, truncate=False):
    start = time.perf_counter_ns()
    with subprocess.Popen([stage / binary, "docker", path, "info"], env={},
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        try:
            conn, _ = server.accept()
            with conn:
                conn.settimeout(3)
                request = b""
                while b"\r\n\r\n" not in request:
                    chunk = conn.recv(2048)
                    if not chunk or len(request) > 8192:
                        raise RuntimeError("invalid request")
                    request += chunk
                if not request.startswith(b"GET /v1.43/info HTTP/1.1\r\n"):
                    raise RuntimeError(request)
                conn.sendall(frame[:-1] if truncate else frame)
            out, err = proc.communicate(timeout=3)
            elapsed = (time.perf_counter_ns() - start) / 1e6
        finally:
            if proc.poll() is None:
                proc.kill()
    if truncate:
        if proc.returncode != 1 or out or not err:
            raise RuntimeError("accepted incomplete body")
    elif proc.returncode or err or out != expected:
        raise RuntimeError((proc.returncode, out, err))
    return elapsed


with socket.socket(socket.AF_UNIX) as server:
    server.bind(path)
    server.listen()
    server.settimeout(3)
    times = {"curl": [], "native": []}
    for name in times:
        sample(name, truncate=True)
    for iteration in range(56):
        for name in (times if iteration % 2 else reversed(times)):
            elapsed = sample(name)
            if iteration >= 6:
                times[name].append(elapsed)
    for name, values in times.items():
        print(name, "n =", len(values), "median ms =", round(statistics.median(values), 3),
              "p95 ms =", round(sorted(values)[47], 3))
PY
