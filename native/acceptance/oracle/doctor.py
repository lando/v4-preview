#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B doctor.py generate /absolute/path/to/reference/lando
#      python3 -B doctor.py check /absolute/path/to/native/lando
"""Compare compiled native doctor reports with stored reference answers."""
from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ANSWERS = HERE / "doctor.json"

CHILD = r'''
import ctypes, socket, sys, threading, time
comm, port, http = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1"
if comm:
    ctypes.CDLL("libc.so.6").prctl(15, comm.encode(), 0, 0, 0)
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(8)
print("ready", flush=True)
def serve(c):
    try:
        if http:
            c.recv(4096)
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
        else:
            time.sleep(30)
    except Exception:
        pass
    finally:
        try:
            c.close()
        except Exception:
            pass
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
'''

ENGINE_CHILD = r'''
import contextlib, os, socket, sys, threading

path, fault = sys.argv[1:]

def listen():
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen(16)
    return server

def send(conn, payload):
    conn.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                 + str(len(payload)).encode() + b"\r\n\r\n" + payload)

def serve(conn):
    with conn:
        conn.settimeout(15)
        try:
            request = b""
            while b"\r\n\r\n" not in request:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                request += chunk
            if fault == "silent":
                while conn.recv(4096):
                    continue
            else:
                body = b'{"ID":"doctor-fixture"}'
                if b"/containers/json" in request.split(b"\r\n", 1)[0]:
                    body = b"[]"
                send(conn, b"not JSON" if fault == "invalid" else body)
        except (TimeoutError, BrokenPipeError, ConnectionResetError):
            return

with contextlib.ExitStack() as stack:
    server = stack.enter_context(listen())
    print("ready", flush=True)
    while True:
        conn, _ = server.accept()
        if fault == "replaced" and not getattr(serve, "replaced", False):
            with conn:
                request = b""
                while b"\r\n\r\n" not in request:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    request += chunk
                if not request:
                    continue
                os.unlink(path)
                server = stack.enter_context(listen())
                serve.replaced = True
                send(conn, b'{"ID":"doctor-fixture"}')
        else:
            threading.Thread(target=serve, args=(conn,), daemon=True).start()
'''


def conf(text):
    def setup(base, home, env):
        (home / "conf").mkdir(parents=True, exist_ok=True)
        (home / "conf" / "config.yml").write_text(text)
    return setup


def net_ca_invalid(base, home, env):
    env["LANDO_TLS_CA_CERTS"] = "not-json"


def net_ca_missing(base, home, env):
    conf("tls:\n  ca:\n    certs:\n      - /no/such/ca.pem\n")(base, home, env)


def net_proxy(base, home, env):
    conf(
        "outboundProxy:\n"
        "  http: http://proxy.example:8080\n"
        "  https: http://proxy.example:8443\n"
        "  noProxy:\n"
        "    - localhost\n"
        "    - .example.com\n"
        "serviceDefaults:\n"
        "  tls:\n"
        "    ca:\n"
        "      inherit: false\n"
        "  outboundProxy:\n"
        "    inherit: true\n"
    )(base, home, env)


def config_bad_yaml(base, home, env):
    conf("router: [unterminated\n")(base, home, env)


def app(extra: str = ""):
    def setup(base: Path, _home: Path, _env: dict[str, str]) -> None:
        (base / ".lando.yml").write_text(
            f"name: demo\n{extra}services:\n  web:\n    type: node:22\n  db:\n    type: postgres\n")
    return setup


def windows_debugger(base: Path, home: Path, env: dict[str, str]) -> None:
    conf("debugger:\n  host: windows\n")(base, home, env)


def wsl(*, args=("--section=debugger-host",), setup=None, route=True, release="6.6.0-microsoft-standard-WSL2", wslinfo="echo nat", env=None):
    """A host that looks like WSL: its kernel release, its default route, and a stand-in `wslinfo`."""
    return {
        "args": list(args), "setup": setup, "listeners": [],
        "wsl": {"route": route, "release": release, "wslinfo": wslinfo},
        "env": {"WSL_DISTRO_NAME": "Ubuntu", "WSL_INTEROP": "/run/WSL/1_interop", **(env or {})},
    }


def landofile_bad_yaml(base: Path, _home: Path, _env: dict[str, str]) -> None:
    (base / ".lando.yml").write_text("services: [\n")


def landofile_bad_name(base: Path, _home: Path, _env: dict[str, str]) -> None:
    (base / ".lando.yml").write_text("name: [bad]\n")


def failed_setup(_base: Path, home: Path, _env: dict[str, str]) -> None:
    folder = home / "data" / "setup"
    folder.mkdir(parents=True)
    (folder / "readiness.json").write_text(json.dumps({
        "status": "failed",
        "providerId": "lando",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "steps": [{"id": "provider", "status": "failed", "evidence": "Runtime installation was interrupted."}],
    }))


def config_invalid(base, home, env):
    conf("router:\n  httpPort: 70000\n")(base, home, env)


def config_conflict_env(base, home, env):
    env["LANDO_CONFIG__ROUTER__BIND_ADDRESS"] = "127.0.0.1"
    env["LANDO_ROUTER_BIND_ADDRESS"] = "0.0.0.0"


def router_unspecified(base, home, env):
    conf("router:\n  bindAddress: 0.0.0.0\n")(base, home, env)


def router_environment(base, home, env):
    env["LANDO_ROUTER_BIND_ADDRESS"] = "0.0.0.0"


def port_helper_disabled(base, home, env):
    conf("router:\n  portHelper: false\n")(base, home, env)


def global_app(base, home, env):
    p = home / "data/global"
    p.mkdir(parents=True)
    f = p / ".lando.dist.yml"
    f.write_text("name: global\nservices:\n  traefik:\n    image: traefik\n  mailpit:\n    image: mailpit\n")
    os.utime(f, (1700000000, 1700000000))


def git_ignore(text):
    def setup(base, home, env):
        p = home / ".config/git"
        p.mkdir(parents=True)
        (p / "ignore").write_text(text)
    return setup


def git_ignore_unsafe(base, home, env):
    p = home / ".config/git"
    p.mkdir(parents=True)
    (p / "ignore").write_text(".lando.local.yml\n")
    (p / "ignore").chmod(0o666)


def debugger_set(base, home, env):
    conf("debugger:\n  host: 192.168.1.10\n")(base, home, env)


def legacy_catalog(base, home, env):
    p = home / "data/snapshots/legacy"
    p.mkdir(parents=True)
    (p / "index.bin").write_text("{}")


def seed_bad(base, home, env):
    p = home / "data"
    p.mkdir(parents=True)
    p.chmod(0o777)


def state_newer(base, home, env):
    p = home / "data/plugin-state/@lando/provider-lando/applied-plans"
    p.mkdir(parents=True)
    (p / "demo.json").write_text('{"version":29,"writtenBy":"9.9.9","data":{}}\n')


def watcher_inotify(base, home, env):
    p = home / "data/global/proxy-traefik"
    p.mkdir(parents=True)
    (p / "watcher-diagnostic.json").write_text(
        json.dumps({
            "version": 1,
            "observedAt": "2026-09-18T12:00:00.000Z",
            "providerId": "lando",
            "watcherHost": "this Linux host",
            "failureClass": "inotify-limit",
            "detail": "error adding file watcher for /etc/traefik/dynamic: no space left on device",
        }) + "\n"
    )


def dynamic_dir(home):
    p = home / "data/global/proxy-traefik/dynamic"
    p.mkdir(parents=True, exist_ok=True)
    return p


def proxy_tls_missing(base, home, env):
    d = dynamic_dir(home)
    (d / "routes-demo.yml").write_text(
        'http:\n'
        '  routers:\n'
        '    demo:\n'
        '      rule: "Host(\\"demo.lndo.site\\")"\n'
        '      entryPoints: [websecure]\n'
        '      service: demo\n'
        '  services:\n'
        '    demo:\n'
        '      loadBalancer:\n'
        '        servers:\n'
        '          - url: http://web.demo.internal:80\n'
    )


LEGACY = '''http:
  routers:
    route-old%2Fapp-0-http:
      rule: "Host(\\"old.lndo.site\\") && PathPrefix(\\"/api\\")"
      entryPoints: [web]
      priority: 65540
      service: route-old%2Fapp-0
      middlewares:
        - "route-old%2Fapp-0-f0-stripPrefix"
        - "route-old%2Fapp-0-f1-addPrefix"
        - "route-old%2Fapp-0-f2-requestHeader"
        - "route-old%2Fapp-0-f3-responseHeader"
        - "route-old%2Fapp-0-f4-redirect"
    route-old%2Fapp-0-https:
      rule: "Host(\\"old.lndo.site\\") && PathPrefix(\\"/api\\")"
      entryPoints: [websecure]
      priority: 65540
      service: route-old%2Fapp-0
      tls: {}
      middlewares:
        - "route-old%2Fapp-0-f0-stripPrefix"
        - "route-old%2Fapp-0-f1-addPrefix"
        - "route-old%2Fapp-0-f2-requestHeader"
        - "route-old%2Fapp-0-f3-responseHeader"
        - "route-old%2Fapp-0-f4-redirect"
  services:
    route-old%2Fapp-0:
      loadBalancer:
        servers:
          - url: http://web.old-app.internal:8080
  middlewares:
    "route-old%2Fapp-0-f0-stripPrefix": {"stripPrefix":{"prefixes":["/api"]}}
    "route-old%2Fapp-0-f1-addPrefix": {"addPrefix":{"prefix":"/v1"}}
    "route-old%2Fapp-0-f2-requestHeader": {"headers":{"customRequestHeaders":{"X-App":"old"}}}
    "route-old%2Fapp-0-f3-responseHeader": {"headers":{"customResponseHeaders":{"X-App":"old"}}}
    "route-old%2Fapp-0-f4-redirect": {"redirectRegex":{"regex":"^.*$","replacement":"https://new.lndo.site","permanent":false}}
tls:
  certificates:
    - certFile: /etc/traefik/dynamic/certs/old%2Fapp.crt
      keyFile: /etc/traefik/dynamic/certs/old%2Fapp.key
'''


def legacy_generated(base, home, env):
    d = dynamic_dir(home)
    (d / "routes-old%2Fapp.yml").write_text(LEGACY)


def legacy_unrecognized(base, home, env):
    d = dynamic_dir(home)
    (d / "routes-old-slug.yml").write_text("http:\n  routers: {}\n")


def acquisition_fallback(base, home, env):
    d = dynamic_dir(home)
    (d / ".lando-port-acquisition.json").write_text(
        json.dumps({"mode": "fallback", "httpPort": 49152, "httpsPort": 49153}) + "\n"
    )


SCENARIOS = {
    "app": {"setup": app(), "listeners": []},
    "app-invalid-setting": {"setup": app("sshAgent: host\n"), "listeners": []},
    "app-provider": {"setup": app("provider: docker\n"), "listeners": []},
    "app-docker": {"args": ["--provider=docker", "--section=provider"], "setup": app(), "listeners": []},
    "app-podman": {"args": ["--provider=podman", "--section=provider"], "setup": app(), "listeners": []},
    "app-unloadable": {"args": ["--section=provider"], "setup": landofile_bad_name, "listeners": []},
    "wsl": wsl(args=()),
    "wsl-no-route": wsl(args=(), route=False),
    "wsl-app": wsl(args=(), setup=app()),
    "wsl-mirrored": wsl(wslinfo="echo mirrored"),
    "wsl-wslinfo-fails": wsl(wslinfo="exit 1"),
    "wsl-wslinfo-hangs": wsl(wslinfo="exec sleep 20"),
    "wsl-wslinfo-out-of-time": wsl(wslinfo="exec sleep 20", env={"LANDO_DOCTOR_SECTION_BUDGET_MS": "1500"}),
    "wsl-no-wslinfo": wsl(wslinfo=None),
    "wsl-other-kernel": wsl(release="6.6.0-generic"),
    "wsl-address": wsl(setup=debugger_set),
    "wsl-windows": wsl(setup=windows_debugger),
    "wsl-windows-no-route": wsl(setup=windows_debugger, route=False),
    "fresh": {"setup": None, "listeners": []},
    **{
        f"engine-{fault}": {
            "args": ["--provider=docker", "--section=provider"],
            "engine": fault, "setup": None, "listeners": [],
        }
        for fault in ("silent", "invalid", "replaced")
    },
    "tmpfs-full": {"args": ["--section=filesystem-watch"], "tmpfs": True, "setup": None, "listeners": []},
    "landofile-bad-yaml": {"args": ["--section=app-config"], "setup": landofile_bad_yaml, "listeners": []},
    "landofile-bad-name": {"args": ["--section=app-config"], "setup": landofile_bad_name, "listeners": []},
    "landofile-missing": {"args": ["--section=app-config"], "setup": None, "listeners": []},
    "ca-missing-fix": {"args": ["--section=certificate-authority", "--fix"], "setup": None, "listeners": []},
    "setup-failed": {"args": ["--section=provider"], "setup": failed_setup, "listeners": []},
    "config-bad-yaml": {"setup": config_bad_yaml, "listeners": []},
    "config-invalid-setting": {"setup": config_invalid, "listeners": []},
    "config-env-conflict": {"setup": config_conflict_env, "listeners": []},
    "net-ca-invalid": {"setup": net_ca_invalid, "listeners": []},
    "net-ca-missing": {"setup": net_ca_missing, "listeners": []},
    "net-proxy": {"setup": net_proxy, "listeners": []},
    "router-unspecified": {"setup": router_unspecified, "listeners": []},
    "router-environment": {"setup": router_environment, "listeners": []},
    "router-port-helper-disabled": {"setup": port_helper_disabled, "listeners": []},
    "global-app-installed": {"setup": global_app, "listeners": []},
    "git-ignore-partial": {"setup": git_ignore(".lando.local.yml\n"), "listeners": []},
    "git-ignore-unsafe-mode": {"setup": git_ignore_unsafe, "listeners": []},
    "debugger-host-set": {"setup": debugger_set, "listeners": []},
    "legacy-catalog": {"setup": legacy_catalog, "listeners": []},
    "seed-bad-mode": {"setup": seed_bad, "listeners": []},
    "state-newer": {"setup": state_newer, "listeners": []},
    "proxy-tls-missing": {"setup": proxy_tls_missing, "listeners": []},
    "watcher-inotify": {"setup": watcher_inotify, "listeners": []},
    "legacy-generated": {"setup": legacy_generated, "listeners": []},
    "legacy-unrecognized": {"setup": legacy_unrecognized, "listeners": []},
    "provider-docker": {"args": ["--provider=docker"], "setup": None, "listeners": []},
    "provider-podman": {"env": {"LANDO_PROVIDER": "podman"}, "setup": None, "listeners": []},
    "advertised-unhealthy": {
        "setup": acquisition_fallback,
        "listeners": [{"comm": "python", "port": 49152, "http": False}],
    },
    "loopback-leftover-http": {
        "setup": acquisition_fallback,
        "listeners": [{"comm": "rootlessport", "port": 49152, "http": False}],
    },
}

PRELOAD_C = r'''
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>

static int blocked_port(unsigned short port) {
    const char *list = getenv("LANDO_DOCTOR_BLOCK_PORTS");
    if (!list) return 0;
    char want[16];
    snprintf(want, sizeof want, "%u", (unsigned)port);
    const char *p = list;
    while (*p) {
        const char *end = strchr(p, ',');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        if (len == strlen(want) && strncmp(p, want, len) == 0) return 1;
        if (!end) break;
        p = end + 1;
    }
    return 0;
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
    static int (*real_connect)(int, const struct sockaddr *, socklen_t);
    if (!real_connect) real_connect = dlsym(RTLD_NEXT, "connect");
    unsigned short port = 0;
    if (addr && addr->sa_family == AF_INET && len >= sizeof(struct sockaddr_in)) {
        port = ntohs(((const struct sockaddr_in *)addr)->sin_port);
    } else if (addr && addr->sa_family == AF_INET6 && len >= sizeof(struct sockaddr_in6)) {
        port = ntohs(((const struct sockaddr_in6 *)addr)->sin6_port);
    }
    if (port != 0 && blocked_port(port)) {
        errno = ECONNREFUSED;
        return -1;
    }
    return real_connect(fd, addr, len);
}
'''

PRELOAD = None


def build_preload(folder: Path):
    compiler = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if compiler is None or sys.platform != "linux":
        return None
    source = folder / "noconnect.c"
    library = folder / "noconnect.so"
    source.write_text(PRELOAD_C)
    result = subprocess.run(
        [compiler, "-shared", "-fPIC", "-O2", "-o", str(library), str(source), "-ldl"],
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        return None
    return library


VERSION = re.compile(r"4\.0\.0-dev(?:\+[A-Za-z0-9.+-]+)?")
HASHED_RUNTIME = re.compile(r"lando-[0-9a-f]{16}")


def normalize(text: str, root: Path) -> str:
    text = text.replace(str(root), "<ROOT>")
    text = VERSION.sub("VERSION", text)
    text = HASHED_RUNTIME.sub("lando-<HASH>", text)
    text = re.sub(r'("pid":")\d+(")', r"\1<PID>\2", text)
    text = re.sub(r"\bpid: \d+", "pid: <PID>", text)
    text = re.sub(r"\bpid \d+", "pid <PID>", text)
    return text


def unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """Refuse an object that names a key twice, which most JSON readers hide."""
    keys = [key for key, _ in pairs]
    twice = {key for key in keys if keys.count(key) > 1}
    if twice:
        raise SystemExit(f"A JSON object repeats {sorted(twice)}")
    return dict(pairs)


def start_fixture(program: str, arguments: list[str]) -> subprocess.Popen[str]:
    proc = subprocess.Popen(
        [sys.executable, "-c", program, *arguments],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    line = proc.stdout.readline().strip()
    if line != "ready":
        err = proc.stderr.read()
        proc.kill()
        raise SystemExit(f"listener failed: {line!r} {err[:200]}")
    return proc


def stop_listener(proc):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def invoke(binary: Path, name: str, spec: dict, fmt: str):
    # Reports cut long messages at a fixed width, so this path stays as long as in the stored answers.
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="doctor-oracle-compared-") as folder:
        root = Path(folder)
        home = root / "home"
        home.mkdir()
        env = {
            "HOME": str(home),
            "PATH": "/usr/bin:/bin",
            "TMPDIR": str(root),
            "NO_COLOR": "1",
            "LANG": "C.UTF-8",
            "LANDO_USER_DATA_ROOT": str(home / "data"),
            "LANDO_USER_CACHE_ROOT": str(home / "cache"),
            "LANDO_USER_CONF_ROOT": str(home / "conf"),
            "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "system"),
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
        }
        if PRELOAD is not None:
            env["LD_PRELOAD"] = str(PRELOAD)
            env["LANDO_DOCTOR_BLOCK_PORTS"] = "80,443,38080,38443"
        env.update(spec.get("env", {}))
        setup = spec.get("setup")
        if setup is not None:
            setup(root, home, env)
        listeners = []
        try:
            for listener in spec.get("listeners", []):
                listeners.append(start_fixture(CHILD, [listener["comm"], str(listener["port"]), "1" if listener["http"] else "0"]))
            if spec.get("listeners"):
                time.sleep(0.2)
            if spec.get("engine"):
                endpoint = root / "engine.sock"
                env["DOCKER_HOST"] = f"unix://{endpoint}"
                listeners.append(start_fixture(ENGINE_CHILD, [str(endpoint), spec["engine"]]))
            argv = ["doctor", *spec.get("args", []), *([] if fmt == "text" else [f"--format={fmt}"])]
            command = [str(binary), *argv]
            if spec.get("tmpfs"):
                target = root / "tmpfs"
                target.mkdir()
                env["TMPDIR"] = str(target)
                command = [
                    "unshare", "-Urm", "sh", "-eu", "-c",
                    'mount -t tmpfs -o size=64k,nr_inodes=8 tmpfs "$TMPDIR"; '
                    'for i in 1 2 3 4 5 6 7; do touch "$TMPDIR/$i"; done; exec "$@"',
                    "doctor-tmpfs", *command,
                ]
            if spec.get("wsl"):
                fake = spec["wsl"]
                (root / "osrelease").write_text(fake["release"] + "\n")
                tools = root / "tools"
                tools.mkdir()
                if fake["wslinfo"] is None:
                    env["PATH"] = str(tools)
                else:
                    (tools / "wslinfo").write_text(f"#!/bin/sh\n{fake['wslinfo']}\n")
                    (tools / "wslinfo").chmod(0o755)
                    env["PATH"] = f"{tools}:{env['PATH']}"
                route = ("/usr/sbin/ip link add eth0 type dummy; /usr/sbin/ip addr add 172.20.0.2/20 dev eth0; "
                         "/usr/sbin/ip link set eth0 up; /usr/sbin/ip route add default via 172.20.0.1; ") if fake["route"] else ""
                command = [
                    "/usr/bin/unshare", "--user", "--map-current-user", "--mount", "--net", "--keep-caps", "/bin/sh", "-eu", "-c",
                    f'/usr/bin/mount --bind "$0" /proc/sys/kernel/osrelease; /usr/sbin/ip link set lo up; {route}'
                    'exec /usr/bin/setpriv --ambient-caps=-all --inh-caps=-all "$@"',
                    str(root / "osrelease"), *command,
                ]
            proc = subprocess.run(
                command, cwd=root, env=env, stdin=subprocess.DEVNULL,
                capture_output=True, text=True, timeout=30,
            )
            if fmt != "text" and proc.stderr:
                raise SystemExit(f"{name}/{fmt} wrote stderr: {proc.stderr[:300]!r}")
        finally:
            for listener in listeners:
                stop_listener(listener)
        if fmt == "json":
            json.loads(proc.stdout, object_pairs_hook=unique)
        return {
            "argv": ["doctor", *spec.get("args", []), *([] if fmt == "text" else [f"--format={fmt}"])],
            "code": proc.returncode,
            "stdout": normalize(proc.stdout, root),
        }


def collect(binary: Path) -> dict:
    parallel = []
    serial = []
    for name, spec in SCENARIOS.items():
        for fmt in ("text", "json"):
            key = f"{name}/{fmt}"
            if spec.get("listeners"):
                serial.append((key, name, spec, fmt))
            else:
                parallel.append((key, name, spec, fmt))
    answers = {}
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        futures = {
            pool.submit(invoke, binary, name, spec, fmt): key
            for key, name, spec, fmt in parallel
        }
        for future in concurrent.futures.as_completed(futures):
            answers[futures[future]] = future.result()
    for key, name, spec, fmt in serial:
        answers[key] = invoke(binary, name, spec, fmt)
    return {key: answers[key] for key in sorted(answers)}



def main():
    global PRELOAD
    if len(sys.argv) != 3 or sys.argv[1] not in {"check", "generate"}:
        raise SystemExit(__doc__)
    binary = Path(sys.argv[2]).resolve(strict=True)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="doctor-preload-") as folder:
        PRELOAD = build_preload(Path(folder))
        found = collect(binary)
    if sys.argv[1] == "generate":
        ANSWERS.write_text(json.dumps(found, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Captured {len(found)} reference doctor cases")
        return 0
    wanted = json.loads(ANSWERS.read_text(encoding="utf-8"))
    if wanted.keys() != found.keys():
        raise SystemExit("Doctor scenario inventory changed; recapture from the reference")
    wrong = []
    for key, actual in found.items():
        if actual != wanted[key]:
            wrong.append(key)
            answer = wanted[key]
            print(f"WRONG {key}: native code {actual['code']} reference {answer['code']}")
            if actual["stdout"] != answer["stdout"]:
                import difflib
                diff = "".join(difflib.unified_diff(
                    answer["stdout"].splitlines(True), actual["stdout"].splitlines(True),
                    fromfile="reference", tofile="native",
                ))
                print(diff[:3000])
    print(f"Doctor: {len(found) - len(wrong)}/{len(found)} cases equal")
    return 1 if wrong else 0


if __name__ == "__main__":
    raise SystemExit(main())
