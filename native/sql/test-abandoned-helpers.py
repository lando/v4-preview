#!/usr/bin/env python3
"""What killed database commands leave behind goes with the next command, and nothing else does.

  test-abandoned-helpers.py NATIVE REFERENCE ENGINE_HOME

ENGINE_HOME is a disposable engine this command powers on and off. The leftovers are made by hand, with the
labels of owners that are dead, alive or cannot be judged, so no large import is needed.
"""
import hashlib
import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

native, reference, home = (Path(value).resolve() for value in sys.argv[1:4])
DATA = home / ".local/share/lando"
SOCKET = DATA / "runtime/run/podman.sock"
ENV = ["env", "-i", f"HOME={home}", "PATH=/usr/bin:/bin:/usr/sbin:/sbin", f"XDG_RUNTIME_DIR=/run/user/{os.getuid()}",
       "LANDO_TELEMETRY=0", "TERM=dumb", "LANG=C.UTF-8"]
HELPER = "docker.io/library/alpine:3.20.3@sha256:beefdbd8a1da6d2915566fde36db9db0b524eb737fc57cd1367effd16dc0d06d"
app = home / "apps" / f"ah{os.getpid() % 10000}"
failures = []


class Engine(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect(str(SOCKET))


def api(method, path, body=None, good=(200, 201, 204, 304)):
    engine = Engine("d")
    engine.request(method, path, None if body is None else json.dumps(body), {"Content-Type": "application/json"})
    reply = engine.getresponse()
    text = reply.read()
    if reply.status not in good:
        raise RuntimeError(f"{method} {path}: {reply.status} {text[:300]!r}")
    return json.loads(text) if text.strip().startswith((b"{", b"[")) else None


def run(program, *words, ok=True):
    done = subprocess.run([*ENV, str(program), *words], cwd=app if app.exists() else home, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if ok and done.returncode:
        raise RuntimeError(f"{program.name} {' '.join(words)}: exit {done.returncode}\n{done.stdout[-1500:]}{done.stderr[-1500:]}")
    return done


def start_token(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def dead_process():
    child = subprocess.Popen(["sleep", "30"])
    owner = {"pid": str(child.pid), "start": start_token(child.pid)}
    child.kill()
    child.wait()
    return owner


ME = {"machine": hashlib.sha256(Path("/etc/machine-id").read_text().strip().encode()).hexdigest()[:32],
      "pid-domain": os.readlink("/proc/self/ns/pid"), "boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
      "pid": str(os.getpid()), "start": start_token("self")}


def labels(owner, root=str(DATA)):
    found = {"dev.lando.role": "data-helper", "dev.lando.provider": "lando", "dev.lando.store": "test", "dev.lando.helper-lifecycle": "process",
             **{f"dev.lando.helper-owner-{key}": value for key, value in owner.items()}}
    return {**found, "dev.lando.helper-data-root": root} if root else found


def cases():
    """name -> (labels, removed by the next command)"""
    dead = {**ME, **dead_process()}
    return {
        "dead": (labels(dead), True),
        "reused-pid": (labels({**ME, "start": "1"}), True),
        "earlier-boot": (labels({**ME, "boot": str(uuid.uuid4())}), True),
        "alive": (labels(ME), False),
        "other-machine": (labels({**dead, "machine": "0" * 32}), False),
        "other-namespace": (labels({**dead, "pid-domain": "pid:[1]"}), False),
        "no-start": (labels({key: value for key, value in dead.items() if key != "start"}), False),
        "other-installation": (labels(dead, "/somewhere/else"), False),
    }


def leave():
    """Make one leftover per case; returns object name -> whether it must go."""
    expected = {}
    for name, (owned, goes) in cases().items():
        stage = str(uuid.uuid4())
        volume = f"lando-db-stage-{stage}"
        api("POST", "/v1.41/volumes/create", {"Name": volume, "Labels": {**owned, "dev.lando.database-stage": stage, "dev.lando.database-stage-app-root": str(app)}})
        container = f"lando-db-server-{stage}"
        api("POST", f"/v1.41/containers/create?name={container}", {"Image": HELPER, "Cmd": ["sleep", "600"], "Labels": owned,
            "HostConfig": {"NetworkMode": "none", "Mounts": [{"Type": "volume", "Source": volume, "Target": "/x"}]}})
        api("POST", f"/v1.41/containers/{container}/start")
        expected[volume] = expected[container] = goes
    # A helper of the reference names no data root and mounts no staging volume.
    name = f"lando-lando-data-{uuid.uuid4()}"
    api("POST", f"/v1.41/containers/create?name={name}", {"Image": HELPER, "Cmd": ["true"], "Labels": labels({**ME, **dead_process()}, None)})
    expected[name] = True
    # A staging volume a publication record still names stays, although its owner is dead.
    stage = str(uuid.uuid4())
    api("POST", "/v1.41/volumes/create", {"Name": f"lando-db-stage-{stage}", "Labels": {**labels({**ME, **dead_process()}), "dev.lando.database-stage": stage}})
    records = DATA / "volume-publication"
    records.mkdir(mode=0o700, exist_ok=True)
    record = records / f"{hashlib.sha256(stage.encode()).hexdigest()}.json"
    record.write_text(json.dumps({"version": 3, "writtenBy": "test", "data": {"transactionId": stage}}))
    expected[f"lando-db-stage-{stage}"] = False
    return expected, record


def objects():
    found = [row["Names"][0].lstrip("/") for row in api("GET", "/v1.41/containers/json?all=true")]
    found += [row["Name"] for row in api("GET", "/v1.41/volumes")["Volumes"]]
    return {name for name in found if name.startswith(("lando-db-", "lando-lando-data-", "lando-volume-", "lando-data-"))}


def wipe():
    for row in api("GET", "/v1.41/containers/json?all=true"):
        name = row["Names"][0].lstrip("/")
        if name in objects():
            api("DELETE", f"/v1.41/containers/{name}?force=true", good=(200, 204, 404))
    for name in objects():
        api("DELETE", f"/v1.41/volumes/{name}", good=(204, 404))


def check(what, condition, detail=""):
    print(f"{'ok  ' if condition else 'FAIL'} {what}{'' if condition else ': ' + str(detail)}", flush=True)
    if not condition:
        failures.append(what)


def after(command):
    expected, record = leave()
    done = run(native, *command, ok=False)
    now = objects()
    wrong = [f"{name} {'kept' if name in now else 'removed'}" for name, goes in expected.items() if (name in now) == goes]
    extra = now - set(expected)
    check(" ".join(command[:1]), done.returncode == 0 and not wrong and not extra, [done.returncode, done.stderr[-600:], wrong, sorted(extra)])
    if command[0] == "db:export":
        listed = run(native, "apps:gc", "--format=json", ok=False).stdout
        kept = [name for name in now if name.startswith("lando-db-stage-") and f"lando-db-server-{name[15:]}" not in now]
        check("apps:gc names a staging volume nobody can judge", bool(kept) and all(name in listed for name in kept), kept)
    record.unlink()
    wipe()


def killed_import(then, program):
    process = subprocess.Popen([*ENV, str(native), "db:import", "dump.sql", "--yes"], cwd=app, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    limit = time.monotonic() + 120
    while process.poll() is None and time.monotonic() < limit and not any(name.startswith("lando-db-server-") for name in objects()):
        time.sleep(0.02)
    process.send_signal(signal.SIGKILL)
    process.wait()
    left = objects()
    check("the killed import left a server and a copy", any(name.startswith("lando-db-stage-") for name in left), left)
    done = run(program, *then, ok=False)
    check(f"{'native' if program == native else 'reference'} {then[0]} after a killed import", done.returncode == 0 and (program != native or not objects()), [done.returncode, done.stderr[-600:], objects()])
    return objects()


def main():
    if SOCKET.exists():
        sys.exit("The engine is already running.")
    run(reference, "setup", "--provider=lando", "--skip-install-ca", "--skip-proxy", "--skip-shell-integration", "--no-interactive", "--yes")
    try:
        app.mkdir(parents=True)
        (app / ".lando.yml").write_text(f"name: {app.name}\nservices:\n  db:\n    type: mariadb:11.4\n    routes: []\n")
        (app / "dump.sql").write_text("DROP TABLE IF EXISTS a;\nCREATE TABLE a (i int);\nINSERT INTO a VALUES (1);\n")
        run(native, "start")
        run(native, "db:import", "dump.sql", "--yes")
        check("a finished import leaves nothing", not objects(), objects())
        for command in (["start"], ["restart"], ["rebuild", "--yes"], ["db:import", "dump.sql", "--yes"], ["db:export", "out.sql", "--yes"], ["stop"]):
            after(command)
        run(native, "start")
        killed_import(["start"], native)
        killed_import(["start"], reference)
        run(native, "db:import", "dump.sql", "--yes")
        check("native import clears what the reference left standing", not objects(), objects())
        killed_import(["destroy", "--yes"], native)
        rest = [row["Name"] for row in api("GET", "/v1.41/volumes")["Volumes"] if app.name in json.dumps(row)]
        check("destroy leaves no volume of the app", not rest, rest)
        records = list((DATA / "volume-publication").glob("*.json"))
        check("no publication record is left", not records, records)
    finally:
        run(reference, "destroy", "--yes", ok=False)
        run(reference, "poweroff", ok=False)
    if failures:
        sys.exit(f"{len(failures)} failed")


main()
