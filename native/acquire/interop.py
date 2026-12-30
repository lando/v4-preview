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
from acquire.test_git import Repository
from acquire.test_npm import registry, sri
from fetch.test import HERE, PeerCase

ORACLE = """
import { Effect } from "effect";
import { makeHostGitTransport } from "@lando/git/transport";
import { makeTestProcessRunner, makeTestSourceStore, withTestSession } from "./source-acquisition/src/testing.ts";
const [root, kind, sha256, input, operation] = process.argv.slice(1);
const archive = operation === "seed" ? { fetch: () => Bun.file(input).bytes() } : undefined;
const git = operation === "seed" && kind === "git" ? makeHostGitTransport(makeTestProcessRunner()) : undefined;
const { store } = await makeTestSourceStore({ root, archive, git });
const locator = {url: "https://mirror.test/input", sha256};
const snapshot = await Effect.runPromise(withTestSession(store, session =>
  kind === "git" ? session.acquireGit({url: input, ref: sha256}, {repair: true}) :
  kind === "file" ? session.acquireFile(locator) : session.acquireArchive(locator, {repair: true})));
const report = await Effect.runPromise(store.gc({
  prune: operation === "prune", olderThanMs: 0, readLockKeys: () => Effect.succeed({status: "missing"})
}));
const row = report.entries.find(entry => entry.id === sha256 && entry.kind === kind);
console.log(JSON.stringify({ digest: snapshot.treeDigest, leased: row.leased, outcome: row.outcome }));
"""

NPM_ORACLE = """
import { Effect } from "effect";
import { makeTestSourceStore, withTestSession } from "./source-acquisition/src/testing.ts";
const [root, registry, integrity, hex, input] = process.argv.slice(1);
const dist = {tarball: registry + "/pkg.tgz", integrity};
const npmRegistry = {
  registryFor: () => registry,
  packument: async () => ({versions: {"1.0.0": {dist}}}),
  tarball: async () => Bun.file(input).bytes()
};
const {store} = await makeTestSourceStore({root, npmRegistry});
const pin = {name: "@scope/tool", version: "1.0.0", integrity: {algorithm: "sha384", hex}};
const snapshot = await Effect.runPromise(withTestSession(store,
  session => session.acquireExactNpm(pin, {network: input !== undefined})));
console.log(snapshot.treeDigest);
"""


class GcResult(TypedDict):
    digest: str
    leased: bool
    outcome: str


class Interop(PeerCase):
    entry = "acquire_probe.main"

    def exchange(self, kind: str, data: bytes) -> None:
        cache = Path(tempfile.mkdtemp(dir=self.root))
        repo = Repository(cache) if kind == "git" else None
        sha = repo.first if repo else hashlib.sha256(data).hexdigest()
        payload = repo.path if repo else cache / "input"
        if not repo:
            payload.write_bytes(data)

        def reference(operation: str) -> GcResult:
            result = subprocess.run(["bun", "-e", ORACLE, cache / "sources", kind, sha, payload, operation],
                                    cwd=HERE.parent, text=True, check=True, stdout=subprocess.PIPE, timeout=20)
            return json.loads(result.stdout)

        with self.peer() as peer:
            if not repo:
                peer.payload = data
            args = [self.client, cache, kind, repo.serve(peer) if repo else peer.url, sha]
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
            self.assertEqual(len(peer.requests), 2 if repo else 1)

    def test_file(self) -> None:
        self.exchange("file", b"abc")

    def test_git(self) -> None:
        self.exchange("git", b"")

    def test_archive(self) -> None:
        # JS sorts UTF-16 code units: U+10000 precedes U+E000.
        self.exchange("archive", archive({"bin/tool": b"abc", "other": "bin/tool",
                                          "\U00010000": b"first", "\ue000": b"second"}))

    def test_npm_registry_index(self) -> None:
        data = archive({"package/bin/tool": b"abc"})
        payload = self.root / "package.tgz"
        payload.write_bytes(data)
        pin = hashlib.sha384(data).hexdigest()
        with self.peer() as peer:
            registry(peer, data, integrity=sri(data))
            for first in ("native", "ts"):
                cache = Path(tempfile.mkdtemp(dir=self.root))
                args = [self.client, cache, "npm", peer.url, "1.0.0"]
                env = {"HEX": pin, "ALGORITHM": "sha384", "LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")])}
                reference = ["bun", "-e", NPM_ORACLE, cache / "sources", peer.url, sri(data), pin]
                if first == "native":
                    native = subprocess.check_output(args, env=env, timeout=10)
                    ts = subprocess.check_output(reference, cwd=HERE.parent, timeout=10)
                else:
                    ts = subprocess.check_output([*reference, payload], cwd=HERE.parent, timeout=10)
                    native = subprocess.check_output(args, env={**env, "OFFLINE": "1"}, timeout=10)
                self.assertEqual(native, ts)
            self.assertEqual(len(peer.requests), 2)


if __name__ == "__main__":
    unittest.main()
