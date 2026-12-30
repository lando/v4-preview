# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: cd native && python3 -B -m acquire.test_plugins dist/lando
"""Install immutable packages from disposable HTTPS origins via the native registry."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from functools import cached_property
from pathlib import Path
from typing import Final, final, override

from acquire.test import archive
from acquire.test_git import Repository
from acquire.test_npm import registry, sri
from fetch.test import PeerCase, certificates

TOKEN: Final = "registry-fixture-only"
NAME: Final = "@scope/tool"


def manifest(version: str) -> bytes:
    return json.dumps({"api": 3, "name": NAME, "version": version, "capabilities": [],
                       "serviceTypes": [{"id": "garden", "base": "l337",
                                         "artifacts": {"default": "httpd:alpine"}, "port": 80,
                                         "resolution": {}}]}).encode()


@final
class Plugins(PeerCase):
    @classmethod
    @override
    def setUpClass(cls) -> None:
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        certificates(cls.root)
        cls.client = Path(sys.argv[1]).resolve()

    @cached_property
    def home(self) -> Path:
        home = Path(tempfile.mkdtemp(dir=self.root))
        sudo = home / "fake/sudo"
        sudo.parent.mkdir()
        _ = sudo.write_text("#!/bin/sh\nexit 1\n")
        sudo.chmod(0o700)
        (home / "project").mkdir()
        return home

    def command(self, *args: str, refuse: bool = False) -> str:
        env = {"HOME": str(self.home), "PATH": f"{self.home}/fake:/usr/bin:/bin",
               "LANDO_SYSTEM_PLUGIN_ROOT": str(self.home / "system"),
               "LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")]),
               "LANDO_TELEMETRY": "0"}
        if "--offline" not in args:
            env["NPM_TOKEN"] = TOKEN
        result = subprocess.run([self.client, *args, "--format=json"], env=env, cwd=self.home / "project",
                                timeout=15, text=True, capture_output=True, stdin=subprocess.DEVNULL)
        self.assertNotIn(TOKEN, result.stdout + result.stderr)
        self.assertEqual(result.returncode, 1 if refuse else 0, result)
        self.assertFalse(list(self.home.glob(".cache/lando/sources/.leases/*")))
        return result.stdout

    def test_publish_prepares_without_uploading(self) -> None:
        project = self.home / "project"
        _ = (project / "plugin.json").write_bytes(manifest("1.0.0"))
        command = "meta:plugin:publish"
        with self.peer() as peer:
            url = f"{peer.url}/private/"
            config = self.home / ".npmrc"
            _ = config.write_text(f"@scope:registry={url}\n")
            _ = (project / ".npmrc").write_text(f"{url[6:]}:_authToken={TOKEN}\n")
            preview = json.loads(self.command(command, "--dry-run", "--no-test", "--tag=next"))
            self.assertEqual(preview["result"], {
                "pluginName": NAME, "pluginRoot": str(project), "registry": url, "tag": "next",
                "packageContents": ["plugin.json"], "dryRun": True, "rebuilt": True, "tested": False,
                "published": False, "exitCode": 0,
            })
            missing = json.loads(self.command(command, "--no-test", refuse=True))
            self.assertEqual(missing["error"]["_tag"], "PluginPublishAuthError")
            _ = config.write_text(f"{url[6:]}:_authToken=${{NPM_TOKEN}}\n")
            stopped = json.loads(self.command(command, "--no-test", f"--registry={url}", refuse=True))
            self.assertEqual(stopped["error"]["_tag"], "NotImplementedError")
            self.assertEqual(peer.requests, [])

    def test_npm_auth_pin_offline_and_revocation(self) -> None:
        package = archive({"package/plugin.json": manifest("1.0.0")})
        spec = f"npm:{NAME}@1.0.0"
        with self.peer() as peer:
            _ = (self.home / ".npmrc").write_text(
                f"@scope:registry={peer.url}/\n{peer.url[6:]}/:_authToken=${{NPM_TOKEN}}\n")
            _ = (self.home / "project/.npmrc").write_text("@scope:registry=https://example.invalid/\n")
            registry(peer, package, integrity=sri(b"wrong"))
            refused = self.command("plugin:add", spec, refuse=True)
            self.assertEqual(json.loads(refused)["error"]["reason"], "IntegrityMismatch")
            self.assertEqual(json.loads(self.command("plugin:list"))["result"], [])
            registry(peer, package, integrity=sri(package))
            installed = self.command("plugin:add", spec)
            self.assertEqual(json.loads(installed)["result"]["name"], NAME)
            self.assertEqual(len(peer.requests), 4)
            for _, headers, _ in peer.requests:
                self.assertEqual(headers.get("Authorization"), "Bearer " + TOKEN)
        digest = f'{json.loads(installed)["result"]["digest"]}'
        held = self.command("update", "--only=plugins", "--dry-run")
        self.assertEqual(json.loads(held)["result"]["pluginResults"][0]["reason"], "trust-required")
        _ = self.command("plugin:trust", NAME, "--digest=" + digest)
        self.assertTrue(json.loads(self.command("plugin:list"))["result"][0]["trusted"])
        current = self.command("update", "--only=plugins", "--json=pluginResults")
        self.assertEqual(json.loads(current)["result"], {"pluginResults": [{
            "kind": "plugin", "name": NAME, "currentVersion": "1.0.0", "selector": "1.0.0",
            "status": "unchanged", "reason": "up-to-date", "targetVersion": "1.0.0",
        }]})
        self.assertTrue(json.loads(self.command("plugin:list"))["result"][0]["trusted"])
        failed = self.command("plugin:update", NAME, spec, "--offline", "--sha256=" + "0" * 64, refuse=True)
        self.assertEqual(json.loads(failed)["error"]["reason"], "IntegrityMismatch")
        self.assertTrue(json.loads(self.command("plugin:list"))["result"][0]["trusted"])
        _ = self.command("plugin:update", NAME, spec, "--offline")
        self.assertFalse(json.loads(self.command("plugin:list"))["result"][0]["trusted"])
        removed = self.command("plugin:remove", NAME, "--yes")
        self.assertEqual(json.loads(removed)["result"], {"pluginName": NAME, "removed": True, "trustStatus": "none"})
        self.assertEqual(json.loads(self.command("plugin:list"))["result"], [])
        _ = self.command("plugin:add", f"{NAME}@1.0.0", "--offline")
        for file in self.home.rglob("*"):
            if file.is_file():
                self.assertNotIn(TOKEN.encode(), file.read_bytes())

    def test_archive_pin_and_named_typescript_refusal(self) -> None:
        package = archive({"release/plugin.json": manifest("2.0.0")})
        legacy = archive({"package/package.json": b'{"name":"@scope/legacy"}', "package/index.ts": b""})
        with self.peer() as peer:
            url = peer.url + "/plugin.tgz"
            peer.routes["/plugin.tgz"] = legacy
            result = self.command("plugin:add", url, "--sha256=" + hashlib.sha256(legacy).hexdigest(), refuse=True)
            self.assertEqual(json.loads(result)["error"]["pluginName"], "@scope/legacy")
            peer.routes["/plugin.tgz"] = package
            failed = self.command("plugin:add", url, "--sha256=" + "f" * 64, refuse=True)
            self.assertEqual(json.loads(failed)["error"]["reason"], "ChecksumMismatch")
            pin = hashlib.sha256(package).hexdigest()
            _ = self.command("plugin:add", url, "--sha256=" + pin)
        self.assertEqual(json.loads(self.command("plugin:list"))["result"][0]["acquired"]["integrity"], pin)
        _ = self.command("plugin:remove", NAME)
        _ = self.command("plugin:add", url, "--sha256=" + pin, "--offline")

    def test_ignored_archive_links_are_refused_even_on_cache_hits(self) -> None:
        package = archive({"package/plugin.json": manifest("1.0.0"), "package/docs/link": "../plugin.json"})
        with self.peer() as peer:
            peer.routes["/plugin.tgz"] = package
            source = (peer.url + "/plugin.tgz", "--sha256=" + hashlib.sha256(package).hexdigest())
            failed = self.command("plugin:add", *source, refuse=True)
            self.assertEqual(json.loads(failed)["error"]["_tag"], "PluginArchiveError")
        failed = self.command("plugin:add", *source, "--offline", refuse=True)
        self.assertEqual(json.loads(failed)["error"]["_tag"], "PluginArchiveError")
        self.assertEqual(json.loads(self.command("plugin:list"))["result"], [])

    def test_git_requires_exact_commit(self) -> None:
        repo = Repository(self.home)
        _ = (repo.path / "plugin.json").write_bytes(manifest("3.0.0"))
        _ = repo.git("add", "plugin.json")
        commit = repo.commit("native plugin")
        with self.peer() as peer:
            url = repo.serve(peer)
            _ = self.command("plugin:add", url + "@main", refuse=True)
            self.assertFalse(peer.requests)
            _ = self.command("plugin:add", url + "@" + commit)
        self.assertEqual(json.loads(self.command("plugin:list"))["result"][0]["acquired"]["integrity"], commit)
        _ = self.command("plugin:remove", NAME)
        _ = self.command("plugin:add", "git+" + url + "@" + commit, "--offline")

    def test_update_replaces_only_the_named_scope(self) -> None:
        source = self.home / "local"
        source.mkdir()
        package = source / "plugin.json"
        _ = package.write_bytes(manifest("1.0.0"))
        _ = self.command("plugin:add", str(source), "--scope=system")
        _ = package.write_bytes(manifest("2.0.0"))
        _ = self.command("plugin:add", str(source))
        _ = package.write_bytes(manifest("3.0.0").replace(NAME.encode(), b"@scope/other"))
        _ = self.command("plugin:update", NAME, str(source), refuse=True)
        _ = package.write_bytes(manifest("3.0.0"))
        _ = self.command("plugin:update", NAME, str(source), "--scope=system")
        self.assertEqual(json.loads(self.command("plugin:list"))["result"][0]["version"], "2.0.0")
        _ = self.command("plugin:remove", NAME)
        self.assertEqual(json.loads(self.command("plugin:list"))["result"][0]["version"], "3.0.0")
        absent = self.command("plugin:remove", NAME, "--yes")
        self.assertEqual(json.loads(absent)["result"], {"pluginName": NAME, "removed": False, "trustStatus": "none"})
        digest = f'{json.loads(self.command("plugin:list"))["result"][0]["digest"]}'
        _ = self.command("plugin:trust", NAME, "--scope=system", "--digest=" + digest)
        removed = self.command("plugin:remove", NAME, "--scope=system", "--yes")
        self.assertEqual(json.loads(removed)["result"], {"pluginName": NAME, "removed": True, "trustStatus": "revoked"})


if __name__ == "__main__":
    _ = unittest.main(argv=[sys.argv[0]])
