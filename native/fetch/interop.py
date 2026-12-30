# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Opt-in downloader comparison. Run python3 -B -m fetch.interop from native."""
from __future__ import annotations

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from fetch.test import ABC, HERE, PeerCase

ORACLE = """
import { Effect, Layer, Result } from "effect";
import { Downloader } from "@lando/sdk/services";
import { layerWith } from "./http-client/src/live.ts";
import { layer } from "./http-client/src/downloader.ts";
import { NetworkTrust } from "./http-client/src/network-trust.ts";
const [root, directory, cases] = process.argv.slice(1);
const trust = {proxy: {noProxy: []}, caPems: [await Bun.file(root).text()], trustHost: false};
const run = Effect.gen(function* () {
  const downloader = yield* Downloader;
  const results = [];
  for (const [filename, url, expectedSha256, expectedSizeBytes, offline] of JSON.parse(cases)) {
    const result = yield* Effect.result(Effect.scoped(downloader.download({
      url, expectedSha256, expectedSizeBytes: expectedSizeBytes ?? undefined, offline,
      destination: {kind: "file", filename, directory}
    })));
    results.push(Result.isSuccess(result) ? String(result.success.sizeBytes) : result.failure._tag);
  }
  return results;
});
console.log(JSON.stringify(await Effect.runPromise(run.pipe(
  Effect.provide(layer.pipe(Layer.provide(layerWith({env: {}, systemCaPems: () => []})))),
  Effect.provideService(NetworkTrust, trust)
))));
"""


class Interop(PeerCase):
    entry = "fetch_probe.main"

    def test_download_outcomes(self) -> None:
        with self.peer() as server, self.peer("wrong") as wrong, self.peer("expired") as expired:
            cases = [
                ("ok", server.url, ABC, 3, False),
                ("chunked", server.url + "/chunked", ABC, None, False),
                ("gzip", server.url + "/gzip", hashlib.sha256(b"abc" * 100000).hexdigest(), None, False),
                ("zstd", server.url + "/zstd", hashlib.sha256(b"a" * 100000).hexdigest(), None, False),
                ("short-gzip", server.url + "/short-gzip", hashlib.sha256(b"abc" * 100000).hexdigest(), None, False),
                ("redirect", server.url + "/same", ABC, None, False),
                ("checksum", server.url, "0" * 64, None, False),
                ("size", server.url, ABC, 2, False),
                ("offline", server.url, ABC, None, True),
                ("scheme", "http://localhost/", ABC, None, False),
                ("truncate", server.url + "/truncate", ABC, None, False),
                ("downgrade", server.url + "/down", ABC, None, False),
                ("wrong", wrong.url, ABC, None, False),
                ("expired", expired.url, ABC, None, False),
            ]
            root = self.root / "root.pem"
            dest = Path(tempfile.mkdtemp(dir=self.root))
            reference = subprocess.run(["bun", "-e", ORACLE, root, dest, json.dumps(cases)],
                                       cwd=HERE.parent, text=True, check=True, stdout=subprocess.PIPE, timeout=30)
            for case, outcome in zip(cases, json.loads(reference.stdout), strict=True):
                name, url, digest, size, offline = case
                with self.subTest(name=name):
                    env = {"ROOT": str(root), "CUSTOM_ONLY": "1"}
                    if size is not None:
                        env["SIZE"] = str(size)
                    if offline:
                        env["OFFLINE"] = "1"
                    native = subprocess.run([self.client, url, dest / "native" / name, digest],
                                            env=env, text=True, capture_output=True, timeout=10)
                    self.assertEqual(native.stdout.split()[0], outcome)
                    self.assertEqual(native.returncode, int(outcome.endswith("Error")))


if __name__ == "__main__":
    unittest.main()
