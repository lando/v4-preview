#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run from native: python3 -B -m unittest fetch.test_release."""
import json
import os
import subprocess
import tempfile
from pathlib import Path
from typing import ClassVar

from fetch.test import HERE, PeerCase, certificates


class CoreRelease(PeerCase):
    entry: ClassVar[str] = "fetch_probe.main"

    def test_verified_replacement(self) -> None:
        with self.peer() as peer:
            peer.routes = {
                "/size": b"truncated",
                "/digest": b"#!/bin/sh\necho 6.0.0\n",
                "/broken": b'#!/bin/sh\ncase "$0" in */lando) exit 1;; esac\necho 5.0.0\n',
                "/next": b"#!/bin/sh\necho 5.0.0\n",
            }
            env = {
                **os.environ,
                "LANDO_TEST_RELEASE_URL": peer.url,
                "BLOOD_NO_VERDICT_CACHE": "1",
                "LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")]),
            }
            _ = subprocess.run(
                [HERE / ".local/blood/blood", "--frozen", "test",
                 "core release preview and verified loopback replacement", "--release", "--engine", "native"],
                env=env, cwd=HERE, check=True, timeout=900,
            )
            self.assertEqual([line.split()[1] for line, _, _ in peer.requests],
                             ["/size", "/digest", "/broken", "/next"])


class CoreUpdate(PeerCase):
    """`lando update` reads the channel like the reference, then refuses by name: nothing verifies it yet."""
    entry: ClassVar[str] = "fetch_probe.main"

    @classmethod
    def setUpClass(cls) -> None:
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        certificates(cls.root)

    def update(self, proxy: str, *args: str, trusted: bool = True, text: bool = False) -> subprocess.CompletedProcess[str]:
        home = tempfile.TemporaryDirectory(dir=self.root)
        self.addCleanup(home.cleanup)
        env = {"HOME": home.name, "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0", "HTTPS_PROXY": proxy}
        if trusted:
            env["LANDO_TLS_CA_CERTS"] = json.dumps([str(self.root / "root.pem")])
        done = subprocess.run([HERE / "dist/lando", "update", *args, *([] if text else ["--format=json"])],
                              env=env, cwd=home.name, capture_output=True, text=True, timeout=120)
        self.assertEqual(sorted(str(path.relative_to(home.name)) for path in Path(home.name).rglob("*") if path.is_file()),
                         [".local/share/lando/in-use.lck"])
        return done

    def error(self, done: subprocess.CompletedProcess[str]) -> dict[str, object]:
        self.assertEqual(done.returncode, 1, done.stderr)
        return json.loads(done.stdout)["error"]

    def test_channel_is_read_then_refused_by_name(self) -> None:
        for channel, args in [("dev", []), ("stable", ["--channel=stable"]), ("next", ["--channel=next", "--dry-run"]),
                              ("dev", ["--only=core"])]:
            with self.subTest(args=args), self.peer(proxy=True) as peer:
                error = self.error(self.update(peer.url.replace("https://localhost", "http://127.0.0.1"), *args))
                manifest = f"https://update.lando.dev/v4/{channel}.json"
                self.assertEqual((error["_tag"], error["channel"], error["manifestUrl"], error["signatureUrl"]),
                                 ("NativeUnsupportedError", channel, manifest, f"{manifest}.sigstore.json"))
                self.assertEqual([line for line, _, _ in peer.requests if not line.startswith("CONNECT")],
                                 [f"GET /v4/{channel}.json HTTP/1.1", f"GET /v4/{channel}.json.sigstore.json HTTP/1.1"])

    def test_network_failure_is_the_reference_error(self) -> None:
        origin = "https://update.lando.dev"
        refused = "the connection was refused (ECONNREFUSED)"
        error = self.error(self.update("http://127.0.0.1:1"))
        self.assertEqual(error["_tag"], "UpdateNetworkError")
        self.assertEqual(error["message"], f"Couldn't download artifact from {origin}: {refused}. Gave up after 3 attempts.")
        self.assertEqual(error["url"], f"{origin}/v4/dev.json")
        self.assertEqual(error["cause"], {
            "urlOrigin": origin, "transportCode": "ECONNREFUSED", "attempts": 3, "reason": "connection-refused",
            "_tag": "DownloadFetchError", "message": error["message"],
            "remediation": f"Couldn't reach {origin} or the proxy; check DNS, VPN, and proxy settings (HTTPS_PROXY or outboundProxy).",
        })
        self.assertEqual(error["remediation"], f"{error['cause']['remediation']} Then run `lando update` again.")
        shown = self.update("http://127.0.0.1:1", text=True)
        self.assertEqual((shown.returncode, shown.stdout), (1, ""))
        self.assertEqual(shown.stderr.splitlines()[:3], [
            f"ℹ Retrying artifact from {origin} (attempt 2 of 3): {refused}.",
            f"ℹ Retrying artifact from {origin} (attempt 3 of 3): {refused}.",
            error["message"],
        ])
        for key in ("cause: DownloadFetchError", "transportCode: ECONNREFUSED", "attempts: 3", f"url: {origin}/v4/dev.json"):
            self.assertIn(key, shown.stderr.splitlines())

    def test_untrusted_origin_is_a_trust_failure(self) -> None:
        with self.peer(proxy=True) as peer:
            error = self.error(self.update(peer.url.replace("https://localhost", "http://127.0.0.1"), trusted=False))
        self.assertEqual((error["_tag"], error["cause"]["reason"], error["cause"]["trustCause"], error["cause"]["attempts"]),
                         ("UpdateNetworkError", "trust", "missing-custom-ca", 1))
        self.assertEqual(error["remediation"],
                         "Supply the issuer CA through tls.ca.certs or LANDO_TLS_CA_CERTS. Then run `lando update` again.")
