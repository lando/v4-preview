#!/usr/bin/env python3
"""Capture an oracle plan and the inputs that produced it for a local fixture."""
import json, os, shutil, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
HOST = {"os": "linux", "user": "aaron", "uid": "1000", "gid": "1000", "home": "/home/aaron"}
FIXED_TIME = "2026-01-01T00:00:00.000Z"

def main():
    name = sys.argv[1]
    app = HERE / "fixtures" / "apps" / name
    home = HERE / "fixtures" / "home"
    home.mkdir(parents=True, exist_ok=True)
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"}
    bun = "/home/aaron/.bun/bin/bun"
    out = home / f".{name}.oracle.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("wb") as stream:
        subprocess.run([bun, "native/acceptance/oracle/plan.ts", str(app)], cwd=ROOT,
                       env=env, stdout=stream, check=True)
    data = json.loads(out.read_text())
    out.unlink()
    folder = HERE / "fixtures" / name
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "plan.json").write_text(json.dumps(data, indent=1) + "\n")
    if not data.get("ok"):
        return
    import hashlib
    common = subprocess.run(["git", "-C", str(app), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                            capture_output=True, text=True, check=True).stdout.strip()
    repo_key = hashlib.sha256(b"repository\0" + common.encode()).hexdigest()
    (folder / "input.json").write_text(json.dumps({
        "document": data["document"], "host": HOST, "appRoot": str(app), "repoGroupKey": repo_key,
        "dataRoot": str(home / ".local" / "share" / "lando"),
        "dataName": data["document"]["name"], "resolvedAt": data["plan"]["metadata"]["resolvedAt"],
        "source": str(app / ".lando.yml"), "files": {},
    }, indent=1) + "\n")

if __name__ == "__main__":
    main()
