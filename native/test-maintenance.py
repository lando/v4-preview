# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: cd native && python3 -B test-maintenance.py dist/lando
"""Exercise maintenance against real, disposable installation and source roots."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def command(home: Path, *args: str, status: int = 0) -> str:
    run = subprocess.run(
        [Path(sys.argv[1]).resolve(), *args, "--format=json"], cwd=home,
        env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"},
        capture_output=True, text=True, timeout=10,
    )
    assert run.returncode == status and not run.stderr, (args, run)
    return run.stdout


def entry(cache: Path, kind: str, digit: str) -> Path:
    path = cache / kind / (digit * (40 if kind == "git" else 64))
    (path / "tree").mkdir(parents=True)
    record = path / "entry.json"
    record.write_text(json.dumps({
        "version": 1, "kind": kind, "id": path.name, "format": 2 if kind == "archive" else 1,
        "provenance": {"source": "fixture"}, "treeDigest": "a" * 64,
    }))
    os.utime(record, (1, 1))
    return path


def sources(home: Path) -> None:
    cache = home / ".cache/lando/sources"
    assert json.loads(command(home, "sources:gc"))["result"]["entries"] == []
    assert not cache.exists()
    for age in ("-1", "abc"):
        invalid = command(home, "sources:gc", "--prune", f"--older-than={age}", status=2)
        assert json.loads(invalid)["error"]["_tag"] == "MalformedCliFlagValueError"
    old = entry(cache, "file", "1")
    live = entry(cache, "file", "2")
    recent = entry(cache, "file", "3")
    os.utime(recent / "entry.json")
    damaged = entry(cache, "archive", "4")
    (damaged / "entry.json").write_text("{")
    git = entry(cache, "git", "5")
    npm = entry(cache, "archive", "6")
    lock = home / ".lando.lock.yml"
    lock.write_text(
        f"includes:\n  - source: 'https://example.test/app.git'\n    resolved: {git.name}\n"
        f"    checksum: {'a'*64}\n  - source: 'npm:@scope/tool'\n    resolved: 1.2.3\n    checksum: {'b'*64}\n"
    )
    (cache / ("root-" + "a" * 64)).write_text(json.dumps({
        "version": 1, "data": {"lockfile": str(lock), "updatedAt": 1},
    }))
    (cache / ("npm-" + "b" * 64)).write_text(json.dumps({
        "version": 1, "data": {"name": "@scope/tool", "version": "1.2.3",
                                "registry": "https://example.test/", "sha256": npm.name},
    }))
    leases = cache / ".leases"
    leases.mkdir()
    for pid, source in ((os.getpid(), live), (2147483647, old)):
        (leases / f"{pid}.json").write_text(json.dumps({
            "pid": pid, "token": str(pid), "createdAt": 1,
            "keys": [{"kind": "file", "sha256": source.name}],
        }))
    preview = json.loads(command(home, "sources:gc"))["result"]
    assert {e["id"] for e in preview["entries"] if e["eligible"]} == {old.name, damaged.name}, preview
    assert {e["id"] for e in preview["entries"] if e["protected"]} == {git.name, npm.name}, preview
    assert old.is_dir() and damaged.is_dir()
    result = json.loads(command(home, "sources:gc", "--prune"))["result"]
    assert result["totals"]["removed"] == 2 and result["totals"]["busy"] == 1, result
    assert not old.exists() and not damaged.exists() and not list(cache.glob(".gc-*"))
    assert sorted(p.name for p in leases.iterdir()) == [f"{os.getpid()}.json"]
    assert all(p.is_dir() for p in (recent, live, git, npm))
    lock.write_text("includes:\n  - source: broken\n")
    result = json.loads(command(home, "sources:gc", "--prune", "--older-than=0"))["result"]
    assert result["totals"]["withheld"] == 2 and git.exists() and npm.exists(), result
    assert not recent.exists() and live.exists()
    (leases / "broken.json").write_text("{")
    command(home, "sources:gc", "--prune", status=1)
    assert live.exists()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        sources(Path(root))
    print("Source cache preview, age, leases, lockfile pins and prune passed")
