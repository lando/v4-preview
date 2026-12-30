# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: cd native && python3 -B test-maintenance.py dist/lando
"""Exercise maintenance against real, disposable installation and source roots."""
import fcntl
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from acceptance.oracle.uninstall import compare, fixture, observations


def command(home: Path, *args: str, status: int = 0) -> str:
    run = subprocess.run(
        [Path(sys.argv[1]).resolve(), *args, "--format=json"], cwd=home,
        env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0",
             "LANDO_USER_CONF_ROOT": str(home / ".config/lando"),
             "LANDO_USER_DATA_ROOT": str(home / ".local/share/lando"),
             "LANDO_USER_CACHE_ROOT": str(home / ".cache/lando")},
        capture_output=True, text=True, timeout=10,
    )
    assert run.returncode == status and not run.stderr, (args, run)
    return run.stdout


def unusable_data_root(home: Path) -> None:
    """Commands that only read need neither a lock nor a writable data root."""
    project = home / "project"
    project.mkdir()
    (project / ".lando.yml").write_text("name: shop\nservices:\n  web:\n    type: node:22\n")
    (home / "file").write_text("x")
    for name in ("sealed", "open"):
        (home / name).mkdir()
    (home / "sealed").chmod(0o555)

    def read(root: str, *args: str) -> tuple[int, dict[str, object]]:
        run = subprocess.run(
            [Path(sys.argv[1]).resolve(), *args, "--format=json"], cwd=project,
            env={"HOME": str(home / "open"), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0",
                 "LANDO_USER_DATA_ROOT": root, "LANDO_USER_CACHE_ROOT": str(home / "open/cache")},
            capture_output=True, text=True, timeout=10,
        )
        return run.returncode, json.loads(run.stdout)

    reads = (["app:config"], ["app:config", "get", "name"], ["app:config:validate"], ["app:config:explain"],
             ["app:config:lint"], ["app:config:translate"], ["meta:sources:gc"])
    for root in (str(home / "sealed"), str(home / "sealed/data"), str(home / "missing"), "relative"):
        for args in reads:
            status, answer = read(root, *args)
            assert status == 0 and answer["ok"] is True, (root, args, answer)

    root = str(home / "file")
    status, answer = read(root, "app:config:explain")
    assert status == 0, answer
    status, answer = read(root, "app:config")
    assert status == 1 and {key: answer["error"][key] for key in ("_tag", "reason", "phase", "path", "detail")} == {
        "_tag": "ManagedFileTransactionError", "reason": "io", "phase": "inspect", "path": "",
        "detail": "Filesystem error: invalid-path."}, answer
    status, answer = read(root, "app:config:translate")
    assert status == 1 and answer["error"]["message"] == "Translation inspect/io: ", answer
    status, answer = read(root, "app:config:lint")
    violation, = answer["result"]["violations"]
    assert status == 1 and violation["reason"] == "ManagedFileTransactionError", answer
    assert [skip["stage"] for skip in answer["result"]["skipped"]] == ["resolve", "planning"], answer
    (home / "sealed").chmod(0o755)


def dispatcher_lock(home: Path) -> None:
    sentinel = home / ".local/share/lando/in-use.lck"
    command(home, "version")
    command(home, "help", "app:trust")
    assert not sentinel.exists()

    error = json.loads(command(home, "app:trust", status=1))["error"]
    assert error["_tag"] == "LandofileNotFoundError"
    assert sentinel.stat().st_mode & 0o777 == 0o600 and sentinel.read_bytes() == b""

    with sentinel.open("r+b") as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        command(home, "version")
        command(home, "help", "app:trust")
        error = json.loads(command(home, "app:trust", status=1))["error"]
        assert error["_tag"] == "LandoInUseError" and error["reason"] == "uninstall-running"

    error = json.loads(command(home, "app:trust", status=1))["error"]
    assert error["_tag"] == "LandofileNotFoundError"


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
    sentinel = home / ".local/share/lando/in-use.lck"
    sentinel.parent.mkdir(parents=True, exist_ok=True)
    sentinel.touch(mode=0o600)
    with sentinel.open() as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        for flags in ((), ("--prune",)):
            blocked = json.loads(command(home, "sources:gc", *flags, status=1))
            assert blocked["error"]["_tag"] == "LandoInUseError"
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


def uninstall(home: Path) -> None:
    binary = home / "custom/lando"
    binary.parent.mkdir()
    binary.write_bytes(b"owned")
    digest = hashlib.sha256(b"owned").hexdigest()
    data = home / ".local/share/lando"
    record = data / "install/record.json"
    record.parent.mkdir(parents=True)
    build = {"version": "4.0.0", "sha256": digest, "size": 5}
    doc = {"version": 1, "data": {
        "executable": {"path": str(binary), "builds": [build]}, "shellProfiles": [],
    }}
    record.write_text(json.dumps(doc))
    keep = data / "app-data"
    keep.write_bytes(b"retain")
    config = home / ".config/lando/config.yml"
    config.parent.mkdir(parents=True)
    config.write_text("userDataRoot: [\n")
    invalid = json.loads(command(home, "uninstall", "--yes", status=1))
    assert invalid["error"]["_tag"] == "ConfigError" and binary.exists() and record.exists()
    config.unlink()
    plan = json.loads(command(home, "uninstall", status=1))
    assert plan["result"]["refused"] and plan["error"]["_tag"] == "LandoCommandError"
    preview = json.loads(command(home, "uninstall", "--yes", "--dry-run"))["result"]
    assert preview["dryRun"] and {s["target"] for s in preview["steps"] if s["status"] == "owned"} == {
        str(binary), str(record),
    }, preview
    assert binary.read_bytes() == b"owned" and record.exists()
    refused = json.loads(command(home, "uninstall", "--purge", "--yes", status=1))
    assert refused["result"]["failed"] and binary.exists() and keep.exists()
    sentinel = data / "in-use.lck"
    sentinel.touch(mode=0o600)
    with sentinel.open() as held:
        fcntl.flock(held, fcntl.LOCK_SH)
        busy = json.loads(command(home, "uninstall", "--yes", status=1))
        assert busy["error"]["_tag"] == "LandoInUseError" and binary.exists() and record.exists()
    binary.write_bytes(b"other")
    changed = json.loads(command(home, "uninstall", "--yes", status=1))
    assert changed["result"]["failed"] and binary.read_bytes() == b"other" and record.exists()
    report = data / "uninstall/report.json"
    assert changed["result"]["reportPath"] == str(report)
    assert changed["result"]["steps"][-2]["detail"].startswith("digest-mismatch:")
    assert json.loads(report.read_text())["steps"] == changed["result"]["steps"]
    report.unlink()
    report.symlink_to(keep)
    unavailable = json.loads(command(home, "uninstall", "--yes", status=1))
    assert "reportPath" not in unavailable["result"] and keep.read_bytes() == b"retain"
    report.unlink()
    target = home / "foreign"
    target.write_bytes(b"owned")
    binary.unlink()
    binary.symlink_to(target)
    command(home, "uninstall", "--yes", status=1)
    assert binary.is_symlink() and target.read_bytes() == b"owned" and record.exists()
    binary.unlink()
    binary.write_bytes(b"owned")
    record.write_text(json.dumps({**doc, "unknown": 1}))
    command(home, "uninstall", "--yes", status=1)
    assert binary.exists() and record.exists()
    record.write_text(json.dumps(doc))
    if os.geteuid() != 0:
        record.parent.chmod(0o500)
        try:
            rollback = json.loads(command(home, "uninstall", "--yes", status=1))
            assert rollback["result"]["failed"] and record.exists()
            assert binary.read_bytes() == b"owned" and not list(binary.parent.glob("lando.restore-*"))
        finally:
            record.parent.chmod(0o700)
    work = binary.parent / ".lando-install"
    work.mkdir(mode=0o700)
    (work / digest).write_bytes(b"owned")
    (work / "other").write_bytes(b"mine")
    result = json.loads(command(home, "uninstall", "--keep-data", "--yes"))
    assert result["ok"] and not binary.exists() and not record.exists(), result
    assert list(work.iterdir()) == [work / "other"] and keep.read_bytes() == b"retain"
    # Interruption after the binary was detached but before retiring its record.
    record.write_text(json.dumps(doc))
    stage = work / f"{digest}.stage-8243e960-064d-4445-bec9-2319ea128490"
    stage.write_bytes(b"owned")
    command(home, "uninstall", "--yes")
    assert not record.exists() and not stage.exists() and (work / "other").read_bytes() == b"mine"
    command(home, "uninstall", "--yes")
    assert keep.read_bytes() == b"retain"


def purge(home: Path) -> None:
    """Refuse the whole installation on unproved ownership, then retire only its targets."""
    fixture(home, "ok")
    data = home / ".local/share/lando"
    cache = home / ".cache/lando"
    config = home / ".config/lando/config.yml"
    runtime = data / "runtime"
    binary = data / "bin/lando"
    record = data / "install/record.json"
    other = home / "second/.local/share/lando"
    for directory in (cache / "logs", cache / "sources", runtime, other / "runtime/storage"):
        directory.mkdir(parents=True)
    foreign = other / "runtime/storage/db.sql"
    foreign.write_bytes(b"second installation")
    installed = binary.read_bytes()
    command(home, "sources:gc", "--prune")
    (publisher,) = (data / "operation-locks").glob("source-cache-*.lck")
    log = cache / "logs/setup.log"
    log.write_bytes(b"log")
    storage = runtime / "storage"
    storage.symlink_to(other / "runtime/storage")
    refused = json.loads(command(home, "uninstall", "--purge", "--yes", status=1))["result"]
    assert refused["steps"][0]["id"] == "running-apps" and refused["steps"][0]["outcome"] == "failed"
    assert storage.is_symlink() and foreign.read_bytes() == b"second installation"
    storage.unlink()
    storage.mkdir()
    for blocker in (storage / "db.sql", data / "bin/mutagen", data / "plugin-state/@lando/provider-docker/applied-plans/app.json",
                    cache / "sources/.leases/active.json", cache / "sources/file" / ("1" * 64) / "tree/file",
                    cache / "logs/second/.local/share/lando/runtime/storage/db.sql", runtime / "bin/private.txt"):
        blocker.parent.mkdir(parents=True, exist_ok=True)
        blocker.write_bytes(b"unverified")
        failed = json.loads(command(home, "uninstall", "--purge", "--yes", status=1))["result"]
        assert failed["failed"] and Path(failed["reportPath"]).is_file()
        assert blocker.read_bytes() == b"unverified" and storage.is_dir() and config.exists()
        assert binary.read_bytes() == installed and record.exists() and log.read_bytes() == b"log"
        blocker.unlink()
        parent = blocker.parent
        while parent not in (storage, data, cache / "sources", binary.parent, log.parent, runtime):
            parent.rmdir()
            parent = parent.parent
    with publisher.open() as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        failed = json.loads(command(home, "uninstall", "--purge", "--yes", status=1))["result"]
        assert [s["id"] for s in failed["steps"] if s["outcome"] == "failed"] == ["caches"] and storage.exists()
    sentinel = data / "in-use.lck"
    sentinel.touch(mode=0o600)
    with sentinel.open() as held:
        fcntl.flock(held, fcntl.LOCK_SH)
        busy = json.loads(command(home, "uninstall", "--purge", "--yes", status=1))
        assert busy["error"]["_tag"] == "LandoInUseError" and binary.exists()
    preview = json.loads(command(home, "uninstall", "--purge", "--dry-run"))["result"]
    assert preview["dryRun"] and storage.exists() and log.exists() and binary.exists() and record.exists()
    result = json.loads(command(home, "uninstall", "--purge", "--yes"))["result"]
    assert [s["id"] for s in result["steps"] if s["outcome"] == "completed"] == [
        "running-apps", "runtime-service", "caches", "user-data-root", "user-cache-root",
        "installed-binary", "install-record", "user-conf-root",
    ]
    assert not data.exists() and not cache.exists() and not config.parent.exists()
    data.symlink_to(other)
    command(home, "uninstall", "--purge", "--yes", status=1)
    assert data.is_symlink() and list(other.iterdir()) == [other / "runtime"]
    assert foreign.read_bytes() == b"second installation"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        dispatcher_lock(Path(root).resolve())
    print("Ordinary dispatch respects installation contention; help and version remain unlocked")
    with tempfile.TemporaryDirectory() as root:
        unusable_data_root(Path(root).resolve())
    print("Read commands need neither a lock nor a writable data root")
    with tempfile.TemporaryDirectory() as root:
        sources(Path(root).resolve())
    print("Source cache preview, age, leases, lockfile pins and prune passed")
    with tempfile.TemporaryDirectory() as root:
        uninstall(Path(root).resolve())
    print("Uninstall preview, contention, changed files, ownership and resume passed")
    if sys.platform == "linux":
        with tempfile.TemporaryDirectory() as root:
            purge(Path(root).resolve())
        print("Purge order, refusal, contention, second installation and symlink isolation passed")
        compare(Path(sys.argv[1]).resolve(), (
            "norecord", "ok", "edited", "symlink", "gone", "outside",
            "traverse", "hardlink", "badjson", "worldwrite",
        ), (("--dry-run",), (), ("--yes",), ("--keep-data", "--yes", "--format=json")))
        observations(Path(sys.argv[1]).resolve())
        print("40 uninstall reference cases and Git, shell and CA observations passed")
