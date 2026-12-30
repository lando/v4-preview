#!/usr/bin/env python3
"""Kill a volume swap at a chosen point and recover it with either program.

  test-crash-live.py NATIVE REFERENCE ENGINE_HOME [--only KILLED/PHASE/RECOVERY] [--type mariadb:11.4]

ENGINE_HOME is a disposable engine this command may power on and off. Native is killed in db:import,
the reference in db:restore, the only database command in which it swaps a volume. Every case gets its own
app: rows (2,'old') are live, rows (1,'new') are in the dump or snapshot. The retry runs before the start.
"""
import argparse
import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

PHASES = ["loading", "staging", "committed", "installing", "swapped"]
ENV_TOOL = Path.home() / ".local/opt/bl/tools/bl-env.sh"

parser = argparse.ArgumentParser()
parser.add_argument("native", type=lambda value: Path(value).resolve())
parser.add_argument("reference", type=lambda value: Path(value).resolve())
parser.add_argument("engine", type=lambda value: Path(value).resolve())
parser.add_argument("--only", action="append", default=[])
parser.add_argument("--type", default="mariadb:11.4")
args = parser.parse_args()
PROGRAMS = {"native": args.native, "reference": args.reference}
DATA = args.engine / ".local/share/lando"
SOCKET = DATA / "runtime/run/podman.sock"
VOLUMES = DATA / "runtime/storage/volumes"
CLIENTS = {"mariadb": ("mariadb", 'MYSQL_PWD=$LANDO_DB_PASSWORD exec mariadb -h 127.0.0.1 -u "$LANDO_DB_USER" -D "$LANDO_DB_NAME" -N -B -e "$1"'),
           "mysql": ("mysql", 'MYSQL_PWD=$LANDO_DB_PASSWORD exec mysql -h 127.0.0.1 -u "$LANDO_DB_USER" -D "$LANDO_DB_NAME" -N -B -e "$1"'),
           "postgres": ("psql", 'PGPASSWORD=$LANDO_DB_PASSWORD exec psql -X -h 127.0.0.1 -U "$LANDO_DB_USER" -d "$LANDO_DB_NAME" -At -F "\t" -v ON_ERROR_STOP=1 -c "$1"')}
CLIENT = CLIENTS[args.type.split(":")[0]]


class Engine(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect(str(SOCKET))


def api(path):
    engine = Engine("d")
    engine.request("GET", path)
    return json.loads(engine.getresponse().read())


def command(program, *words):
    return ["sh", str(ENV_TOOL), str(args.engine), str(PROGRAMS[program]), *words]


def run(app, program, *words, ok=True):
    done = subprocess.run(command(program, *words), cwd=app, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if ok and done.returncode:
        sys.exit(f"{program} {' '.join(words)} failed ({done.returncode})\n{done.stdout[-2000:]}{done.stderr[-2000:]}")
    return done


def sql(app, query, ok=True):
    return run(app, "reference", "exec", "--service=db", "--", "sh", "-ec", CLIENT[1], CLIENT[0], query, ok=ok).stdout


def rows(app):
    found = run(app, "reference", "exec", "--service=db", "--", "sh", "-ec", CLIENT[1], CLIENT[0], "SELECT id, word FROM proof ORDER BY id", ok=False)
    return found.stdout.strip() if found.returncode == 0 else f"unavailable ({found.returncode})"


def names(directory):
    try:
        return os.listdir(directory)
    except FileNotFoundError:
        return []


def reached(phase, root):
    found = names(root)
    stage = next((name for name in found if name.startswith(".lando-import-")), None)
    replaced = any(name.startswith(".lando-replaced-") for name in found)
    installing = any(name.startswith(".lando-installing-") for name in found)
    if phase == "staging":
        return stage is not None and not replaced
    if phase == "committed":
        return replaced and stage is not None and not installing
    if phase == "installing":
        return installing and stage is not None and any(not name.startswith(".lando-") for name in found)
    return replaced and stage is None


def helpers():
    """Host pids of processes in storage helpers, whose first process carries the script."""
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                text = Path(f"/proc/{entry}/cmdline").read_bytes()
            except OSError:
                continue
            if text.startswith(b"sh\0-c\0") and b"/lando-data" in text and (b".lando-import-" in text or b"lando-volume-helper" in text):
                yield int(entry)


def crash(program, phase, app, words, root):
    log = open(app / "killed.out", "w")
    process = subprocess.Popen(command(program, *words), cwd=app, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
    deadline = time.monotonic() + 180
    helper, scanned = None, 0
    while process.poll() is None and time.monotonic() < deadline:
        if phase == "loading":
            if any(name.startswith("lando-db-server-") for row in api("/v1.41/containers/json") for name in [row["Names"][0].lstrip("/")]):
                time.sleep(1)
                break
            time.sleep(0.05)
            continue
        if reached(phase, root):
            break
        if time.monotonic() - scanned > 0.05 and not any(name.startswith(".lando-") for name in names(root)):
            scanned = time.monotonic()
    else:
        sys.exit(f"{program} ended ({process.poll()}) before the {phase} phase\n{(app / 'killed.out').read_text()[-2000:]}")
    os.kill(process.pid, signal.SIGSTOP)
    if phase != "loading":
        for helper in helpers():
            os.kill(helper, signal.SIGKILL)
    os.kill(process.pid, signal.SIGKILL)
    process.wait()


def leftovers(app):
    owner = app.name
    markers = [name.split("-")[1] for name in names(volume(app)) if name.startswith((".lando-import-", ".lando-replaced-", ".lando-installing-"))]
    stages = [v["Name"] for v in api("/v1.41/volumes")["Volumes"] if v["Name"].startswith("lando-db-stage-") and (v.get("Labels") or {}).get("dev.lando.storage-owner", str(app)).endswith(owner)]
    containers = [row["Names"][0] for row in api("/v1.41/containers/json?all=true") if row["Names"][0].lstrip("/").startswith(("lando-db-", "lando-volume-", "lando-data-"))]
    return {"markers": sorted(markers), "stages": len(stages), "helpers": len(containers), "records": len(list((DATA / "volume-publication").glob("*.json")))}


def volume(app):
    return next(iter(VOLUMES.glob(f"*{app.name}*/_data")), VOLUMES / "missing")


def summary(done):
    text = (done.stdout + done.stderr).strip()
    return {"exit": done.returncode, "text": text[-1800:]}


def case(killed, phase, recovery):
    app = args.engine / "apps" / f"c{killed[0]}{PHASES.index(phase)}{recovery[0]}{os.getpid()}"
    app.mkdir()
    (app / ".lando.yml").write_text(f"name: {app.name}\nservices:\n  db:\n    type: {args.type}\n    creds:\n      database: proof\n      password: Crash-Password\n    routes: []\n")
    run(app, "reference", "start")
    # Many root entries keep the renames of one swap observable.
    data = "/var/lib/mysql" if CLIENT[0] != "psql" else '"$PGDATA"'
    run(app, "reference", "exec", "--service=db", "--user=root", "--", "sh", "-c", f"cd {data} && for i in $(seq 600); do : >lando-pad-$i; done && chown --reference=. lando-pad-*")
    sql(app, "CREATE TABLE proof (id int PRIMARY KEY, word varchar(8)); INSERT INTO proof VALUES (1,'new')")
    run(app, "reference", "db:export", "dump.sql", "--service=db", "--yes")
    if killed == "reference":
        taken = json.loads(run(app, "reference", "db:snapshot", "--service=db", "--format=json").stdout.strip().splitlines()[-1])
        words = ["db:restore", (taken.get("envelope") or taken)["result"]["snapshotId"], "--service=db", "--yes"]
    else:
        words = ["db:import", "dump.sql", "--service=db", "--yes"]
    sql(app, "DELETE FROM proof")
    sql(app, "INSERT INTO proof VALUES (2,'old')")
    crash(killed, phase, app, words, volume(app))
    result = {"case": f"{killed}/{phase}/{recovery}", "after kill": leftovers(app)}
    result["retry"] = summary(run(app, recovery, "db:import", "dump.sql", "--service=db", "--yes", ok=False))
    result["after retry"] = leftovers(app)
    result["start"] = summary(run(app, recovery, "start", ok=False))
    result["rows"] = rows(app)
    result["pads"] = sum(name.startswith("lando-pad-") for name in names(volume(app)))
    result["after start"] = leftovers(app)
    print(json.dumps(result, indent=1), flush=True)
    run(app, "reference", "destroy", "--yes", ok=False)


def main():
    if SOCKET.exists():
        sys.exit("The engine is already running.")
    subprocess.run(command("reference", "setup", "--provider=lando", "--skip-install-ca", "--skip-proxy", "--skip-shell-integration",
                           "--no-interactive", "--yes"), cwd=args.engine, check=True, stdout=subprocess.DEVNULL)
    try:
        for killed in PROGRAMS:
            for phase in PHASES:
                if killed == "reference" and phase == "loading":
                    continue
                for recovery in PROGRAMS:
                    if not args.only or any(f"{killed}/{phase}/{recovery}".startswith(only) for only in args.only):
                        case(killed, phase, recovery)
    finally:
        subprocess.run(command("reference", "poweroff"), cwd=args.engine, stdout=subprocess.DEVNULL)


main()
