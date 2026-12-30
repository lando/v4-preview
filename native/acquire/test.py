# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run with python3 -B -m acquire.test from native after configure.py."""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from collections.abc import Mapping
from functools import cached_property
from pathlib import Path

from fetch.peer import SECRET
from fetch.test import ABC, PeerCase


def archive(entries: Mapping[str, bytes | str | None], fmt: int = tarfile.PAX_FORMAT) -> bytes:
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz", format=fmt) as tar:
        for name, value in entries.items():
            info = tarfile.TarInfo(name)
            if isinstance(value, bytes):
                info.size = len(value)
                info.mode = 0o755
                tar.addfile(info, io.BytesIO(value))
            elif value is None:
                info.type = tarfile.LNKTYPE
                info.linkname = "target"
                tar.addfile(info)
            else:
                info.type = tarfile.SYMTYPE
                info.linkname = value
                tar.addfile(info)
    return data.getvalue()


class Acquire(PeerCase):
    entry = "acquire_probe.main"

    @cached_property
    def cache(self) -> Path:
        return Path(tempfile.mkdtemp(dir=self.root))

    @property
    def store(self) -> Path:
        return self.cache / "sources"

    @property
    def env(self) -> Mapping[str, str]:
        return {"LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")])}

    def probe(self, url: str, kind: str = "file", digest: str = ABC, failure: str = "", **env: str) -> Path:
        result = subprocess.run([self.client, self.cache, kind, url, digest], env={**self.env, **env},
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, int(bool(failure)), (result.stdout, result.stderr))
        self.assertFalse(list(self.store.glob(".staging-*")))
        self.assertFalse(list((self.store / ".leases").glob("*")))
        target = self.store / kind / digest
        if failure:
            self.assertEqual(result.stdout.strip(), f"Failure.{failure}")
        else:
            entry = json.loads((target / "entry.json").read_text())
            self.assertEqual(entry["treeDigest"], result.stdout.strip())
            self.assertEqual(entry["id"], digest)
            self.assertEqual(entry["kind"], kind)
            self.assertEqual(entry["version"], 1)
            self.assertEqual(entry["format"], 1 if kind == "file" else 2)
            self.assertNotIn(SECRET, str(entry))
        return target / "tree"

    def test_file_lease_warm_repair(self) -> None:
        with self.peer() as peer:
            url = peer.url + f"/tool?token={SECRET}"
            with subprocess.Popen([self.client, self.cache, "file", url, ABC], env={**self.env, "HOLD": "1"},
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
                try:
                    self.assertIsNotNone(proc.stdout)
                    assert proc.stdout is not None
                    digest = proc.stdout.readline().strip()
                    self.assertEqual(digest, hashlib.sha256(b'["file","file",false,3]\0abc').hexdigest())
                    lease_path, = (self.store / ".leases").glob("*.json")
                    lease = json.loads(lease_path.read_text())
                    self.assertEqual(lease["pid"], proc.pid)
                    self.assertEqual(lease["token"], lease_path.stem)
                    self.assertEqual(lease["keys"], [{"kind": "file", "sha256": ABC}])
                    self.assertGreater(lease["createdAt"], 0)
                finally:
                    proc.communicate(input="x", timeout=5)
            tree = self.probe("https://mirror.test/file", OFFLINE="1")
            self.assertEqual((tree / "file").read_bytes(), b"abc")
            self.assertEqual(json.loads((tree.parent / "entry.json").read_text())["provenance"]["source"],
                             peer.url + "/tool")
            (tree / "file").write_bytes(b"bad")
            self.probe(url, failure="OfflineMiss", OFFLINE="1")
            self.probe(url)
            self.assertEqual((tree / "file").read_bytes(), b"abc")
            self.assertEqual(len(peer.requests), 2)
            previous, = self.store.glob(".replaced-*")
            self.assertEqual((previous / "tree/file").read_bytes(), b"bad")

    def test_bad_pin_never_published(self) -> None:
        with self.peer() as peer:
            self.probe(peer.url, digest="../unsafe", failure="InvalidLocator")
            self.assertFalse(peer.requests)
            for kind in ("file", "archive"):
                tree = self.probe(peer.url, kind, "0" * 64, "ChecksumMismatch")
                self.assertFalse(tree.parent.exists())

    def test_pinned_size_is_checked_only_when_given(self) -> None:
        payload = archive({"bin/tool": b"abc"})
        digest = hashlib.sha256(payload).hexdigest()
        with self.peer() as peer:
            peer.payload = payload
            for wrong in (len(payload) - 1, len(payload) + 1):
                tree = self.probe(peer.url, "archive", digest, "FetchFailed { 0: Failure.SizeMismatch }", SIZE=str(wrong))
                self.assertFalse(tree.parent.exists())
            self.probe(peer.url, "archive", digest, SIZE=str(len(payload)))
        with self.peer() as peer:
            peer.payload = b"abc"
            self.probe(peer.url)

    def test_archive_modes_links_extended_names_and_reuse(self) -> None:
        name = "dir/" + "a" * 130
        with self.peer() as peer:
            for fmt in (tarfile.PAX_FORMAT, tarfile.GNU_FORMAT):
                payload = archive({name: b"abc", "bin/go": "../" + name, "dangling": "missing"}, fmt)
                peer.payload = payload
                digest = hashlib.sha256(payload).hexdigest()
                tree = self.probe(peer.url, "archive", digest)
                self.assertEqual((tree / "bin/go").read_bytes(), b"abc")
                self.assertTrue((tree / name).stat().st_mode & 0o100)
                self.assertEqual(os.readlink(tree / "dangling"), "missing")
                self.probe(peer.url, "archive", digest, OFFLINE="1")
            self.assertEqual(len(peer.requests), 2)

    def test_archive_breakouts_rejected_before_publication(self) -> None:
        with self.peer() as peer:
            for bad in [{"../outside": b"x"}, {"/absolute": b"x"}, {"C:/escape": b"x"},
                        {"hard": None}, {"link": "/tmp"}, {"a": ".", "b": "a/../escape"},
                        {"link/child": b"x", "link": "other"}, {"a": "b", "b": "a"}]:
                with self.subTest(entries=bad):
                    peer.payload = archive(bad)
                    digest = hashlib.sha256(peer.payload).hexdigest()
                    tree = self.probe(peer.url, "archive", digest, "ExtractFailed")
                    self.assertFalse(tree.parent.exists())

    def test_multi_chunk_archive_and_incomplete_trailer(self) -> None:
        content = hashlib.shake_256(b"archive").digest(1_048_577)
        packed = archive({"large": content})
        with self.peer() as peer:
            for payload in (packed, gzip.decompress(packed)):
                peer.payload = payload
                tree = self.probe(peer.url, "archive", hashlib.sha256(payload).hexdigest())
                self.assertEqual((tree / "large").read_bytes(), content)
            peer.payload = packed[:-1]
            digest = hashlib.sha256(peer.payload).hexdigest()
            tree = self.probe(peer.url, "archive", digest, "ExtractFailed")
            self.assertFalse(tree.parent.exists())

    def test_symlinked_cache_namespace(self) -> None:
        self.store.mkdir()
        dest = self.cache / "foreign"
        dest.mkdir()
        (self.store / "file").symlink_to(dest, target_is_directory=True)
        self.probe("https://mirror.test/tool", failure="Cache")
        self.assertFalse(list(dest.iterdir()))


if __name__ == "__main__":
    unittest.main()
