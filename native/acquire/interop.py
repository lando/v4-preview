# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Opt-in TS/native cache exchange. Run python3 -B -m acquire.interop from native."""
from __future__ import annotations

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import TypedDict

from acquire.test import archive
from fetch.test import HERE, PeerCase

ORACLE = """
import { Effect } from "effect";
import { makeTestSourceStore, withTestSession } from "./source-acquisition/src/testing.ts";
const [root, kind, sha256, input, operation] = process.argv.slice(1);
const archive = operation === "seed" ? { fetch: () => Bun.file(input).bytes() } : undefined;
const { store } = await makeTestSourceStore({ root, archive });
const locator = {url: "https://mirror.test/input", sha256};
const snapshot = await Effect.runPromise(withTestSession(store, session =>
  kind === "file" ? session.acquireFile(locator) : session.acquireArchive(locator, {repair: true})));
const report = await Effect.runPromise(store.gc({
  prune: operation === "prune", olderThanMs: 0, readLockKeys: () => Effect.succeed({status: "missing"})
}));
const row = report.entries.find(entry => entry.id === sha256 && entry.kind === kind);
console.log(JSON.stringify({ digest: snapshot.treeDigest, leased: row.leased, outcome: row.outcome }));
"""


class GcResult(TypedDict):
    digest: str
    leased: bool
    outcome: str


class Interop(PeerCase):
    entry = "acquire_probe.main"

    def exchange(self, kind: str, data: bytes) -> None:
        sha = hashlib.sha256(data).hexdigest()
        cache = Path(tempfile.mkdtemp(dir=self.root))
        payload = cache / "input"
        payload.write_bytes(data)

        def reference(operation: str) -> GcResult:
            result = subprocess.run(["bun", "-e", ORACLE, cache / "sources", kind, sha, payload, operation],
                                    cwd=HERE.parent, text=True, check=True, stdout=subprocess.PIPE, timeout=20)
            return json.loads(result.stdout)

        with self.peer() as peer:
            peer.payload = data
            args = [self.client, cache, kind, peer.url, sha]
            env = {"LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")]), "HOLD": "1"}
            with subprocess.Popen(args, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
                try:
                    assert proc.stdout is not None
                    digest = proc.stdout.readline().strip()
                    self.assertEqual(reference("prune"), {"digest": digest, "leased": True, "outcome": "busy"})
                finally:
                    proc.communicate("x", timeout=5)
            self.assertEqual(reference("prune")["outcome"], "removed")
            seeded = reference("seed")
            warm = subprocess.run(args, env={"OFFLINE": "1"}, capture_output=True, check=True, text=True, timeout=5)
            self.assertEqual(warm.stdout.strip(), seeded["digest"])
            self.assertEqual(len(peer.requests), 1)

    def test_file(self) -> None:
        self.exchange("file", b"abc")

    def test_archive(self) -> None:
        # JS sorts UTF-16 code units: U+10000 precedes U+E000.
        self.exchange("archive", archive({"bin/tool": b"abc", "other": "bin/tool",
                                          "\U00010000": b"first", "\ue000": b"second"}))


if __name__ == "__main__":
    unittest.main()
