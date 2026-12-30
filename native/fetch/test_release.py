#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run from native: python3 -B -m unittest fetch.test_release."""
import json
import os
import subprocess
from typing import ClassVar

from fetch.test import HERE, PeerCase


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
