#!/usr/bin/env python3
"""Reference plans for many projects, each planned once for the same content.

  reference.py OUT_DIR APPS_DIR [--provider NAME] [--home DIR] [--purpose existing] [--capabilities live] [NAME=VALUE...]

Writes OUT_DIR/<project folder>.json for every folder of APPS_DIR, as plan.ts prints it. An answer is
kept under native/.local/oracle by the content and path of the project, the home folder, the options,
and the reference sources, so another run copies it.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
STORE = REPO / "native/.local/oracle"
BATCH = 200
PROCESSES = 3


def git(*args):
    return subprocess.run(["git", *args], cwd=REPO, check=True, capture_output=True, text=True).stdout


def content(folder, skip=()):
    """A digest of each file and link below a folder."""
    found = hashlib.sha256()
    for path in sorted(folder.rglob("*")):
        name = path.relative_to(folder)
        if name.as_posix().startswith(tuple(skip)) or path.is_dir() and not path.is_symlink():
            continue
        data = os.readlink(path).encode() if path.is_symlink() else path.read_bytes() if path.is_file() else b""
        found.update(f"{name}\0{path.lstat().st_mode}\0{len(data)}\0".encode() + data)
    return found.hexdigest()


def plan(apps, out, home, provider="lando", purpose="create", capabilities="declared-first", env=None):
    """Write the answer for each project of `apps`, which need different folder names, and return how many ran."""
    changed = git("status", "--porcelain", "--", ":/", ":!/native", ":!/docs")
    if changed:
        sys.exit(f"The reference has uncommitted changes:\n{changed}")
    reference = [line for line in git("ls-tree", "HEAD").splitlines() if not line.endswith(("\tnative", "\tdocs"))]
    reference.append((HERE / "plan_app.ts").read_text())
    # Lando writes these itself.
    shared = json.dumps([reference, content(home, (".local/", ".cache/", ".bun/", ".config/lando/host-approvals.json")), str(home), provider, purpose, capabilities, env or {}], sort_keys=True)
    out.mkdir(parents=True, exist_ok=True)
    STORE.mkdir(parents=True, exist_ok=True)
    missing = []
    for app in apps:
        key = STORE / (hashlib.sha256(f"{shared}\0{app}\0{content(app)}".encode()).hexdigest() + ".json")
        if key.exists():
            shutil.copyfile(key, out / f"{app.name}.json")
        else:
            missing.append((app, key))
    if missing:
        # Lando keeps plans here that a change of its own code does not outdate.
        shutil.rmtree(home / ".cache/lando", ignore_errors=True)

    def run(batch):
        with tempfile.TemporaryDirectory(dir=STORE) as scratch:
            subprocess.run(["bun", str(HERE / "plans.ts"), scratch, purpose, capabilities, *(str(app) for app, _ in batch)],
                           cwd=REPO, check=True, stdout=subprocess.DEVNULL, env={
                               "HOME": str(home), "PATH": os.environ["PATH"], "LANDO_TELEMETRY": "0", "LANDO_PROVIDER": provider} | (env or {}))
            for app, key in batch:
                shutil.copyfile(Path(scratch) / f"{app.name}.json", out / f"{app.name}.json")
                (Path(scratch) / f"{app.name}.json").rename(key)

    with ThreadPoolExecutor(PROCESSES) as pool:
        list(pool.map(run, (missing[i:i + BATCH] for i in range(0, len(missing), BATCH))))
    return len(missing)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("out", type=Path)
    parser.add_argument("apps", type=Path)
    parser.add_argument("--provider", default="lando")
    parser.add_argument("--home", type=Path, help="defaults to the folder home beside APPS_DIR")
    parser.add_argument("--purpose", default="create")
    parser.add_argument("--capabilities", default="declared-first")
    parser.add_argument("env", nargs="*")
    args = parser.parse_args()
    apps = args.apps.resolve()
    home = (args.home or apps.parent / "home").resolve()
    home.mkdir(parents=True, exist_ok=True)
    folders = sorted(app for app in apps.iterdir() if app.is_dir())
    ran = plan(folders, args.out.resolve(), home, args.provider, args.purpose, args.capabilities, dict(item.split("=", 1) for item in args.env))
    print(f"{len(folders)} projects, {ran} planned now")


if __name__ == "__main__":
    main()
