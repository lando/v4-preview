# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run python3 -B -m acquire.test_npm from native."""
from __future__ import annotations

import base64
import hashlib
import json
import subprocess
import tempfile
import unittest
from functools import cached_property
from pathlib import Path

from acquire.test import archive
from fetch.peer import Peer
from fetch.test import PeerCase


def registry(peer: Peer, data: bytes, **checks: str) -> None:
    dist = {"tarball": peer.url + "/pkg.tgz", **checks}
    peer.routes["/%40scope%2Ftool"] = json.dumps({"versions": {"1.0.0": {"dist": dist}}}).encode()
    peer.routes["/pkg.tgz"] = data


def sri(data: bytes) -> str:
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


class Npm(PeerCase):
    entry = "acquire_probe.main"

    @cached_property
    def cache(self) -> Path:
        return Path(tempfile.mkdtemp(dir=self.root))

    def probe(self, url: str, failure: str = "", *, version: str = "1.0.0", **variables: str) -> str:
        env = {"LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")]), **variables}
        result = subprocess.run([self.client, self.cache, "npm", url, version], env=env,
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, int(bool(failure)), (result.stdout, result.stderr))
        if failure:
            self.assertEqual(result.stdout.strip(), "Failure." + failure)
        self.assertFalse(list(self.cache.glob("sources/.leases/*")))
        self.assertFalse(list(self.cache.glob("sources/.staging-*")))
        return result.stdout.strip()

    def test_private_metadata_does_not_authorize_another_tarball_origin(self) -> None:
        data = archive({"package/tool": b"xyz"})
        token = "fixture-only"
        with self.peer() as registry_peer, self.peer() as mirror:
            dist = {"tarball": mirror.url + "/pkg.tgz", "integrity": sri(data)}
            registry_peer.routes["/%40scope%2Ftool"] = json.dumps({"versions": {"1.0.0": {"dist": dist}}}).encode()
            mirror.routes["/pkg.tgz"] = data
            self.probe(registry_peer.url, BEARER=token)
            self.assertEqual(registry_peer.requests[0][1]["Authorization"], "Bearer " + token)
            self.assertNotIn("Authorization", mirror.requests[0][1])
            for record in self.cache.rglob("*"):
                if record.is_file():
                    self.assertNotIn(token.encode(), record.read_bytes())

    def test_exact_tarball_and_package_file_pins(self) -> None:
        data = archive({"package/bin/tool": b"abc", "package/link": "bin/tool", "package/dir": "bin"})
        with self.peer() as peer:
            registry(peer, data, integrity=sri(data))
            self.probe(peer.url, "IntegrityMismatch", HEX="0" * 128)
            self.probe(peer.url, "IntegrityMismatch", FILE="bin/tool", HEX=hashlib.sha512(data).hexdigest())
            self.assertFalse(list(self.cache.glob("sources/npm-*")))
            self.assertFalse(list(self.cache.glob("sources/archive/*")))
            digest = self.probe(peer.url, HEX=hashlib.sha512(data).hexdigest())
            for alg in ("sha224", "sha256", "sha384", "sha512"):
                for payload, extra in [(data, {}), (b"abc", {"FILE": "bin/tool"})]:
                    pin = hashlib.new(alg, payload).hexdigest()
                    self.assertEqual(self.probe(peer.url, ALGORITHM=alg, HEX=pin, OFFLINE="1", **extra), digest)
            for path in ("link", "dir/tool", "../bin/tool", "/tool"):
                self.probe(peer.url, "IntegrityMismatch", FILE=path, HEX=hashlib.sha512(b"abc").hexdigest())
            self.probe(peer.url, "IntegrityMismatch", HEX="0" * 128, OFFLINE="1")
            self.probe(peer.url + "/other", "OfflineMiss", OFFLINE="1")
            self.assertEqual(len(peer.requests), 6)

    def test_registry_integrity_precedence(self) -> None:
        data = archive({"package/tool": b"xyz"})
        checksum = hashlib.sha1(data).hexdigest()
        with self.peer() as peer:
            self.probe(peer.url, "InvalidLocator", version="latest")
            self.probe(peer.url, "InvalidLocator", NAME="../pkg")
            self.assertFalse(peer.requests)
            registry(peer, data)
            self.probe(peer.url, "VersionNotFound", version="2.0.0")
            self.probe(peer.url, "IntegrityMissing")
            self.assertEqual(len(peer.requests), 2)
            registry(peer, data, integrity=sri(b"bad") + " " + sri(data), shasum=checksum)
            self.probe(peer.url, "RegistryIntegrity { 0: sha512 }")
            registry(peer, data, shasum="0" * 40)
            self.probe(peer.url, "RegistryShasum")
            self.assertFalse(list(self.cache.glob("sources/npm-*")))
            registry(peer, data, shasum=checksum.upper())
            self.probe(peer.url)
            tree = self.cache / "sources/archive" / hashlib.sha256(data).hexdigest() / "tree"
            self.assertEqual((tree / "package/tool").read_bytes(), b"xyz")


if __name__ == "__main__":
    unittest.main()
