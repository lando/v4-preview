#!/usr/bin/env python3
"""Layered overrides, env expressions, includes, TypeScript, and invalid files."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

BIN = Path(__file__).resolve().parents[2] / "dist" / "landofile"


def run(args, cwd):
    return subprocess.run([str(BIN), *args], cwd=cwd, text=True, capture_output=True)


def write(root: Path, name: str, text: str) -> None:
    (root / name).write_text(text)


def main() -> int:
    failed = 0
    tmp = Path(tempfile.mkdtemp(prefix="blood-config-extra-"))
    try:
        layered = tmp / "layered"
        layered.mkdir()
        write(layered, ".lando.base.yml", "name: base\nlando: \"^4\"\nservices:\n  web:\n    type: node:22\n")
        write(layered, ".lando.yml", "name: layered\n")
        write(layered, ".lando.local.yml", "name: local\n")
        proc = run(["load", str(layered)], tmp)
        doc = json.loads(proc.stdout)
        if proc.returncode != 0 or doc.get("name") != "local":
            print("FAIL layered", proc.returncode, proc.stdout, proc.stderr)
            failed += 1
        else:
            print("ok  layered overrides")

        envdir = tmp / "envexpr"
        envdir.mkdir()
        write(envdir, ".lando.yml", "name: envexpr\nlando: \"^4\"\nrecipe:\n  id: empty\n  version: 0.1.0\n  producer:\n    sourceKind: bundled\n    packageName: \"@lando/recipe-empty\"\n    recipeId: empty\n    manifestVersion: 0.1.0\n    contentDigest: sha256:b30a73d2e3c5b6c1c8923aac91cc172b2af40c08056c5da70915314c3be70639\n  options: {}\nservices:\n  web:\n    type: 'node:{{ default(env.LANDO_NODE_VERSION, \"lts\") }}'\n")
        proc = run(["load", str(envdir)], tmp)
        doc = json.loads(proc.stdout)
        if doc.get("services", {}).get("web", {}).get("type") != "node:lts":
            print("FAIL env", proc.stdout)
            failed += 1
        else:
            print("ok  env default expression")

        tsdir = tmp / "ts"
        tsdir.mkdir()
        write(tsdir, ".lando.ts", "export default { name: 'nope' }\n")
        proc = run(["load", str(tsdir)], tmp)
        err = json.loads(proc.stderr)
        if proc.returncode != 2 or err.get("tag") != "LandofileTypeScriptUnsupportedError":
            print("FAIL ts", proc.returncode, proc.stderr)
            failed += 1
        else:
            print("ok  typescript refusal")

        inc = tmp / "inc"
        inc.mkdir()
        write(inc, ".lando.yml", "name: inc\nincludes: [https://example.com/a.yml]\n")
        proc = run(["load", str(inc)], tmp)
        err = json.loads(proc.stderr)
        if proc.returncode != 2 or err.get("tag") != "LandofileRemoteIncludeUnsupportedError":
            print("FAIL include", proc.returncode, proc.stderr)
            failed += 1
        else:
            print("ok  remote include refusal")

        invalids = [
            ("duplicate.yml", "name: a\nname: b\n", "LandofileParseError"),
            ("malformed.yml", "name: [\n", "LandofileParseError"),
        ]
        bad = tmp / "bad"
        bad.mkdir()
        for name, text, tag in invalids:
            root = bad / name.replace(".", "_")
            root.mkdir()
            write(root, ".lando.yml", text)
            proc = run(["load", str(root)], tmp)
            err = json.loads(proc.stderr or proc.stdout)
            if proc.returncode == 0 or err.get("tag") != tag:
                print("FAIL invalid", name, proc.returncode, proc.stderr)
                failed += 1
            else:
                print(f"ok  invalid {name}")

        print(f"{'ok' if failed == 0 else 'FAIL'} extra corpus")
        return 0 if failed == 0 else 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
