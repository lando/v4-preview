# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run python3 -B -m acquire.test_git. Only the fixture server has Git."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from functools import cached_property
from pathlib import Path

from fetch.peer import Peer
from fetch.test import PeerCase


class Repository:
    def __init__(self, root: Path) -> None:
        self.path = root / "remote"
        self.path.mkdir()
        self.git("init", "-q", "--initial-branch=main")
        (self.path / "bin").mkdir()
        tool = self.path / "bin/tool"
        tool.write_bytes(b"#!/bin/sh\nexit 0\n")
        tool.chmod(0o755)
        (self.path / "alias").symlink_to("bin/tool")
        (self.path / "binary").write_bytes(b"\0\xfe" * 8192)
        (self.path / "similar").write_bytes(b"\0\xfe" * 8192 + b"!")
        self.first = self.commit("first")
        self.git("tag", "-a", "v1", "-m", "annotated")
        self.git("update-index", "--add", "--cacheinfo", f"160000,{self.first},nested")
        self.middle = self.commit("middle")
        self.git("branch", "v1")
        self.tip = self.commit("tip")

    def git(self, *args: str, data: bytes | None = None) -> bytes:
        return subprocess.run(["git", "-c", "core.hooksPath=", "-c", "user.name=test",
                               "-c", "user.email=test@example.test", *args], cwd=self.path,
                              env={"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"},
                              input=data, capture_output=True, check=True, timeout=5).stdout

    def commit(self, name: str) -> str:
        (self.path / "file").write_text(name + "\n")
        self.git("add", "file" if name != "first" else ".")
        self.git("commit", "-qm", name)
        return self.git("rev-parse", "HEAD").decode().strip()

    def serve(self, peer: Peer) -> str:
        refs = self.git("upload-pack", "--stateless-rpc", "--advertise-refs", ".")
        peer.routes["/remote.git/info/refs?service=git-upload-pack"] = b"001e# service=git-upload-pack\n0000" + refs
        peer.upload = self.upload
        return peer.url + "/remote.git"

    def upload(self, body: bytes) -> bytes:
        return self.git("upload-pack", "--stateless-rpc", ".", data=body)


class Git(PeerCase):
    entry = "acquire_probe.main"

    @cached_property
    def cache(self) -> Path:
        return Path(tempfile.mkdtemp(dir=self.root))

    def probe(self, url: str, ref: str, *, offline: bool = False, failure: str = "") -> str:
        env = {"PATH": str(self.cache / "empty"), "LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")])}
        if offline:
            env["OFFLINE"] = "1"
        result = subprocess.run([self.client, self.cache, "git", url, ref], env=env,
                                capture_output=True, timeout=10, text=True)
        self.assertEqual(result.returncode, int(bool(failure)), (result.stdout, result.stderr))
        if failure:
            self.assertEqual(result.stdout.strip(), f"Failure.{failure}")
        self.assertFalse(list(self.cache.glob("sources/.leases/*")))
        self.assertFalse(list(self.cache.glob("sources/.staging-*")))
        return result.stdout.strip()

    def test_checkout_and_reuse(self) -> None:
        repo = Repository(self.cache)
        with self.peer() as peer:
            url = repo.serve(peer)
            for ref, commit, name in [("v1", repo.first, "first"), (repo.middle, repo.middle, "middle"),
                                      ("HEAD", repo.tip, "tip")]:
                with self.subTest(ref=ref):
                    digest = self.probe(url, ref)
                    tree = self.cache / "sources/git" / commit / "tree"
                    self.assertEqual((tree / "file").read_text(), name + "\n")
                    self.assertFalse((tree / ".git").exists())
                    self.assertEqual((tree / "binary").read_bytes(), b"\0\xfe" * 8192)
                    self.assertEqual((tree / "similar").read_bytes(), b"\0\xfe" * 8192 + b"!")
                    self.assertEqual(os.readlink(tree / "alias"), "bin/tool")
                    self.assertTrue((tree / "bin/tool").stat().st_mode & 0o100)
                    self.assertEqual((tree / "nested").is_dir(), name != "first")
                    self.assertEqual(self.probe(url, commit, offline=True), digest)
            self.assertEqual(len(peer.requests), 6)
            self.probe(url, "refs/heads/v1")
            self.assertEqual(len(peer.requests), 7)
            key = hashlib.sha256((url + "\0refs/heads/v1").encode()).hexdigest()
            frame = json.loads((self.cache / f"sources/ref-{key}").read_text())
            self.assertEqual(frame["data"]["commit"], repo.middle)

    def test_rejects_mismatched_and_corrupt_packs(self) -> None:
        repo = Repository(self.cache)
        with self.peer() as peer:
            url = repo.serve(peer)
            self.probe(url, "../main", failure="InvalidLocator")
            self.probe("ssh://localhost/repo", "HEAD", failure="GitHostAccessRequired")
            self.assertFalse(peer.requests)
            self.probe(peer.url + "/private.git", "HEAD", failure="GitHostAccessRequired")
            self.assertEqual(len(peer.requests), 1)
            peer.upload = lambda body: repo.upload(body.replace(repo.tip.encode(), repo.middle.encode()))
            self.probe(url, repo.tip, failure="IntegrityMismatch")
            peer.upload = lambda body: repo.upload(body)[:-1]
            self.probe(url, "main", failure="IntegrityMismatch")
            self.assertFalse(list(self.cache.glob("sources/git/*")))


if __name__ == "__main__":
    unittest.main()
