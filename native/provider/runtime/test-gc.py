# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: cd native && python3 -B provider/runtime/test-gc.py dist/lando
"""Missing-root and snapshot GC through the shipped CLI and a disposable socket."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path
from socket import socket
from test import FakeEngine


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class Images(FakeEngine):
    def __init__(self, home: Path) -> None:
        self.data = home / ".local/share/lando"
        self.root = home / "missing"
        self.owner = digest(f"owner\0{self.root}")
        self.deleted: list[str] = []
        self.change = ""
        super().__init__({})

    def serve(self, c: socket) -> None:
        request = self.read_request(c)
        if not request:
            return
        method, path, *_ = request
        route = path.removeprefix("/v6.0.0").split("?")[0]
        if method == "DELETE":
            self.deleted.append(path)
            self.send(c, 200, b"[]")
            return
        if route == "/libpod/info":
            graph = "/other" if self.change == "moved" else "/engine"
            self.send(c, 200, json.dumps({"host": {"hostname": "fixture"}, "store": {"graphRoot": graph}}).encode())
            return
        if route == "/containers/json":
            self.send(c, 200, b"[{}]" if self.change == "busy" else b"[]")
            return
        if route in ("/networks", "/volumes"):
            self.send(c, 200, b"[]" if route == "/networks" else b'{"Volumes":[]}')
            return
        rows = []
        for name in ("old", "fresh", "foreign", "extra", "legacy", "saved", "incomplete"):
            labels = {
                "dev.lando.app": "missing", "dev.lando.app-root": str(self.root),
                "dev.lando.store": "db", "dev.lando.provider": "podman",
                "dev.lando.volume-snapshot": "TRUE", "dev.lando.snapshot-id": name,
                "dev.lando.snapshot-store": digest(str(self.data / "snapshots")),
            }
            if name == "foreign":
                labels["dev.lando.snapshot-store"] = digest("other")
            if name == "incomplete":
                del labels["dev.lando.app-root"]
            tags = [f"localhost/lando-volume-snapshot:{name}"]
            if name == "extra":
                tags.append("other:latest")
            rows.append({"Id": "sha256:" + digest(name), "RepoTags": tags, "Labels": labels,
                         "Created": int(time.time()) if name == "fresh" else 1700000000, "Size": 42})
        if route == "/images/json":
            self.send(c, 200, json.dumps(rows).encode())
            if self.change == "move":
                self.change = "moved"
        elif route == f"/images/{digest('old')}/json":
            old = rows[0]
            if self.change == "tags":
                old["RepoTags"] = ["replacement:latest"]
            self.send(c, 200, json.dumps({**old, "Config": {"Labels": old["Labels"]}}).encode())
        else:
            self.send(c, 404)

    def cli(self, *args: str, status: int = 0) -> str:
        home = self.root.parent
        env = {"HOME": str(home), "PATH": f"{home}/fake:/usr/bin:/bin", "LANDO_TELEMETRY": "0",
               "LANDO_TEST_PODMAN_SOCKET": self.path, "LANDO_TEST_DOCKER_SOCKET": str(home / "absent")}
        run = subprocess.run([Path(sys.argv[1]).resolve(), *args, "--format=json"], env=env,
                             cwd=home, capture_output=True, text=True, timeout=15, stdin=subprocess.DEVNULL)
        assert run.returncode == status and not run.stderr, (args, run)
        return run.stdout

    def sidecar(self, name: str) -> Path:
        path = self.data / "snapshots" / self.owner / "db" / f"{name}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        return path

    def snapshot(self, name: str, *, archive: bool = False) -> None:
        info: dict[str, str | int | dict[str, str | int]] = {
                "owner": {"appRoot": str(self.root), "dataRoot": str(self.data), "ownerKey": self.owner},
                "id": name, "store": {"app": "missing", "store": "db", "scope": "app"},
                "digest": digest(name), "sizeBytes": len(name) if archive else 42,
                "createdAt": "2024-01-01T00:00:00.000Z"}
        if archive:
            info["format"] = "tar"
            self.sidecar(name).with_suffix(".tar").write_text(name)
        else:
            info["native"] = {"provider": "podman", "format": "native", "id": name,
                              "digest": digest(name), "sizeBytes": 42}
        self.sidecar(name).write_text(json.dumps({"version": 7, "writtenBy": "4.0.0", "data": info}))


def snapshots(engine: Images) -> None:
    engine.snapshot("saved")
    index = engine.data / "snapshots/legacy/index.bin"
    index.parent.mkdir()
    index.write_text(json.dumps({"version": 1, "data": [{"native": {"provider": "podman", "id": "legacy"}}]}))
    preview = json.loads(engine.cli("snapshots:gc"))["result"]
    assert (preview["totalCount"], preview["totalBytes"]) == (1, 42), preview
    assert preview["providers"][1]["orphans"][0]["id"] == "old"
    assert json.loads(engine.cli("snapshots:gc", "--prune", status=1))["error"]["_tag"] == "CommandConfirmationError"
    for change in ("busy", "tags", "move"):
        engine.change = change
        refuse = engine.cli("snapshots:gc", "--prune", "--yes", status=1)
        assert json.loads(refuse)["error"]["_tag"] == "DataTransferError"
    engine.change = ""
    engine.sidecar("saved").write_text("{")
    engine.cli("snapshots:gc", "--prune", "--yes", status=1)
    assert not engine.deleted
    engine.snapshot("saved")
    result = json.loads(engine.cli("snapshots:gc", "--prune", "--yes"))["result"]
    assert result["removedCount"] == 1
    assert engine.deleted == [f"/v6.0.0/images/{digest('old')}?noprune=true"]


def journals(engine: Images) -> None:
    directory = engine.data / "accelerated-starts"
    directory.mkdir(parents=True)
    key = digest(json.dumps(json.dumps(["user", str(engine.root)], separators=(",", ":"))))
    file = directory / f"{key}.json"
    entry = {"appId": "missing", "appRoot": str(engine.root), "attemptId": "once", "providerId": "podman",
             "mountPlanDigest": "example", "engineId": "sync", "targets": [], "sessions": []}
    for phase in ("preparing", "completed"):
        file.write_text(json.dumps({"version": 3, "writtenBy": "4.0.0", "data": {**entry, "phase": phase}}))
        file.chmod(0o600)
        engine.cli("apps:gc", "--prune", "--yes", "--provider=docker")
        assert file.exists()
        if phase == "preparing":
            report = json.loads(engine.cli("apps:gc", "--prune", "--yes", status=1))["result"]
            assert report["roots"][0]["outcome"] == "retained" and file.exists()
        else:
            report = json.loads(engine.cli("apps:gc", "--prune", "--yes"))["result"]
            assert report["completedJournalsRemoved"] == 1 and not file.exists()


def missing(engine: Images) -> None:
    identity = engine.data / "app-data-identity" / f"{engine.owner}.json"
    identity.parent.mkdir(parents=True)
    identity.write_text(json.dumps({"version": 2, "writtenBy": "4.0.0",
                                    "data": {"name": "missing", "appRoot": str(engine.root)}}))
    engine.root.mkdir()
    assert not json.loads(engine.cli("apps:gc"))["result"]["candidates"]
    engine.root.rmdir()
    assert json.loads(engine.cli("apps:gc", "--prune", status=1))["error"]["_tag"] == "CommandConfirmationError"
    engine.cli("apps:gc", "--prune", "--yes", "--provider=podman", "--volumes")
    engine.cli("apps:gc", "--prune", "--yes")
    assert identity.exists()
    engine.cli("apps:gc", "--prune", "--yes", "--volumes")
    assert not identity.exists()
    engine.snapshot("save", archive=True)
    file = engine.sidecar("save")
    archive = file.with_suffix(".tar")
    kept = json.loads(engine.cli("apps:gc", "--prune", "--yes"))["result"]
    assert kept["roots"][0]["confirmed"] is False and archive.read_text() == "save"
    approved = kept["candidates"][0]["recovery"]["approval"]
    archive.write_text("edit")
    stale = json.loads(engine.cli("apps:gc", "--prune", "--approve", approved, status=1))["result"]
    assert stale["unmatchedApprovals"] == [approved]
    engine.cli("apps:gc", "--prune", "--approve", stale["candidates"][0]["recovery"]["approval"], status=1)
    assert archive.read_text() == "edit" and file.exists()
    archive.unlink()
    archive.symlink_to(file)
    assert json.loads(engine.cli("apps:gc"))["result"]["unreadableRecords"]
    archive.unlink()
    archive.write_text("save")
    fresh = json.loads(engine.cli("apps:gc"))["result"]["candidates"][0]["recovery"]["approval"]
    engine.cli("apps:gc", "--prune", "--approve", fresh)
    assert not file.exists() and not archive.exists()


if __name__ == "__main__":
    for check in (missing, journals, snapshots):
        with tempfile.TemporaryDirectory() as directory, closing(Images(Path(directory))) as fixture:
            sudo = Path(directory) / "fake/sudo"
            sudo.parent.mkdir()
            sudo.write_text("#!/bin/sh\nexit 1\n")
            sudo.chmod(0o700)
            check(fixture)
            print(f"gc: {check.__name__} passed")
