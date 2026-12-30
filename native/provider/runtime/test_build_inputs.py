"""Exercise source acquisition and the actual build upload against isolated HTTPS and engine peers."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from collections.abc import Mapping
from functools import cached_property
from io import BytesIO
from pathlib import Path
from tarfile import TarFile, open as open_tar
from typing import final, override

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from acquire.test import archive
from fetch.test import ABC, PeerCase, certificates
from provider.runtime.request_engine import Engine
from provider.runtime.test import NATIVE, FakeEngine, load_plan


def content(tar: TarFile, name: str) -> bytes:
    entry = tar.extractfile(name)
    assert entry is not None, name
    return entry.read()


@final
class BuildInputs(PeerCase):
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
        return Path(tempfile.mkdtemp(dir=self.root))

    @property
    def sources(self) -> Path:
        return self.home / ".cache/lando/sources"

    @cached_property
    def plan(self):
        return load_plan(self.home)

    @cached_property
    def engine(self) -> FakeEngine:
        engine = FakeEngine(self.plan, "build-frame")
        self.addCleanup(engine.close)
        return engine

    @cached_property
    def env(self) -> dict[str, str]:
        return {"HOME": str(self.home), "LANDO_TLS_CA_CERTS": json.dumps([str(self.root / "root.pem")])}

    def command(self, *inputs: Mapping[str, object]) -> list[Path | str]:
        self.plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {
            "buildSteps": [{"phase": "build", "command": ["true"], "acquisitions": inputs}],
        }
        plan = self.home / "plan.json"
        _ = plan.write_text(json.dumps(self.plan))
        return [self.client, plan, self.engine.path, "prepare"]

    def prepare(self, *inputs: Mapping[str, object]) -> str:
        result = subprocess.run(self.command(*inputs), env=self.env, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 1, result)
        self.assertFalse(list(self.sources.glob(".leases/*")))
        self.assertFalse(list(self.sources.glob(".staging-*")))
        return result.stderr

    @staticmethod
    def file(url: str) -> dict[str, object]:
        return {"kind": "file", "contextName": "tool", "path": "/bin/tool", "executable": True,
                "url": url, "sha256": ABC}

    def builds(self) -> list[bytes]:
        return [body for method, path, body in self.engine.requests
                if method == "POST" and path.startswith("/v6.0.0/build?")]

    def test_no_composer_download_before_project_approval(self) -> None:
        app = Path(self.plan["root"])
        _ = (app / ".lando.yml").write_text("""name: approval
services:
  web:
    type: php:8.5
    secrets: [npmrc]
secrets:
  npmrc:
    content: "auth=${secret:WIRE_FIXTURE_TOKEN}"
""")
        with self.peer(proxy=True) as proxy:
            env = {**self.env, "PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "docker",
                   "DOCKER_HOST": f"unix://{self.engine.path}", "LANDO_TELEMETRY": "0",
                   "HTTPS_PROXY": proxy.url.replace("https:", "http:")}
            result = subprocess.run([NATIVE / "dist/lando", "start", "--format=json"], cwd=app, env=env,
                                    stdin=subprocess.DEVNULL, text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 1, result)
            error = json.loads(result.stdout.splitlines()[-1])["envelope"]["error"]
            self.assertEqual(error["_tag"], "HostApprovalRequiredError")
            self.assertFalse(proxy.requests)
            self.assertFalse(self.sources.exists())

    def test_checksum_failure_never_uploads_or_publishes(self) -> None:
        with self.peer() as origin:
            origin.payload = b"wrong"
            error = self.prepare(self.file(origin.url + "/file?token=private-value"))
            self.assertEqual(len(origin.requests), 1)
        self.assertIn("ArtifactBuild", error)
        self.assertIn(f"{origin.url}/file: expected {ABC}, got {hashlib.sha256(b'wrong').hexdigest()}", error)
        self.assertNotIn("private-value", error)
        self.assertFalse(self.builds())
        self.assertFalse((self.sources / "file" / ABC).exists())

    def test_offline_hit_miss_and_build_failure(self) -> None:
        with self.peer() as origin:
            source = self.file(origin.url + "/file")
            self.assertIn("image.build", self.prepare(source))
            self.assertEqual(len(origin.requests), 1)
        self.assertIn("image.build", self.prepare(source))
        first, second = self.builds()
        self.assertEqual(first, second)
        with open_tar(fileobj=BytesIO(second)) as tar:
            tool = tar.getmember(".lando-files/tool")
            self.assertEqual(tool.mode, 0o755)
            self.assertEqual(content(tar, tool.name), b"abc")
            self.assertIn(b'COPY [".lando-files/tool","/bin/tool"]\nRUN ["true"]', content(tar, "Dockerfile"))
        _ = (self.sources / "file" / ABC / "tree/file").write_bytes(b"bad")
        self.assertIn(f"Unable to acquire tool for the build: Couldn't download file from {origin.url}: "
                      "the connection was refused (ECONNREFUSED).", self.prepare(source))
        self.assertEqual(len(self.builds()), 2)

    def test_file_and_git_origin_failures_read_like_the_reference(self) -> None:
        network = "Lando fetches this repository on your host with your own git and SSH setup, without prompting."
        refs = "/tool.git/info/refs?service=git-upload-pack"
        git = {"kind": "git", "contextName": "repo", "destination": "/opt/tool", "ref": "v1"}
        with self.peer() as origin:
            origin.statuses["/composer.phar"] = 404
            error = self.prepare(self.file(origin.url + "/composer.phar"))
            self.assertIn(f"Unable to acquire tool for the build: Couldn't download composer.phar from {origin.url}: "
                          "the origin returned HTTP 404.", error)
            self.assertIn("Check network, proxy, and CA settings; this pinned file needs host network access once "
                          "if it is not cached.", error)
            git["url"] = origin.url + "/tool.git"
            origin.statuses[refs] = 404
            error = self.prepare(git)
            self.assertIn("Unable to fetch the git source for /opt/tool: Git server returned HTTP 404.", error)
            self.assertIn("Check the Git repository URL and its visibility.", error)
            origin.statuses[refs] = 500
            error = self.prepare(git)
            self.assertIn("Unable to fetch the git source for /opt/tool: Git server returned HTTP 500.", error)
            self.assertIn(network, error)
            del origin.statuses[refs]
            head = "a" * 40 + " HEAD\0ofs-delta shallow\n"
            origin.routes[refs] = (b"001e# service=git-upload-pack\n0000" + f"{len(head) + 4:04x}{head}".encode()
                                   + b"0000")
            error = self.prepare(git)
            self.assertIn("Unable to fetch the git source for /opt/tool: Git HTTP source acquisition failed.", error)
            self.assertIn(network, error)
            requests = len(origin.requests)
            error = self.prepare({**git, "ref": "bad..ref"})
            self.assertIn("Unable to fetch the git source for /opt/tool: Invalid git ref: bad..ref", error)
            self.assertIn("Choose a literal tag, branch, or full commit SHA.", error)
            self.assertEqual(len(origin.requests), requests)
        error = self.prepare(git)
        self.assertIn("Unable to fetch the git source for /opt/tool: Could not transfer the Git HTTP response.", error)
        self.assertFalse(self.builds())

    def test_npm_registry_failures_read_like_the_reference(self) -> None:
        network = ("Check registry access, proxy, and CA settings. This exact package needs host network access "
                   "once if it is not cached.")
        label = "Unable to acquire @scope/tool@1.0.0 for the build: "
        npm = {"kind": "npm", "name": "@scope/tool", "version": "1.0.0", "contextName": "pkg", "destination": "/app"}
        tarball = "/@scope/tool/-/tool-1.0.0.tgz"
        dist = {"tarball": "https://registry.npmjs.org" + tarball, "integrity": "sha512-" + "A" * 86 + "=="}
        self.env["HTTPS_PROXY"] = "http://127.0.0.1:1"
        error = self.prepare(npm)
        self.assertIn(label + 'Could not fetch npm metadata for "@scope/tool" from https://registry.npmjs.org/: '
                      "Transport error (GET https://registry.npmjs.org/@scope%2ftool)", error)
        self.assertIn(network, error)
        with self.peer(proxy=True) as registry:
            self.env["HTTPS_PROXY"] = registry.url.replace("https:", "http:")
            registry.statuses["/%40scope%2Ftool"] = 404
            error = self.prepare(npm)
            self.assertIn(label + 'npm package "@scope/tool" was not found in the registry '
                          "https://registry.npmjs.org/.", error)
            self.assertIn(network, error)
            registry.statuses["/%40scope%2Ftool"] = 500
            self.assertIn(label + 'npm registry https://registry.npmjs.org/ returned HTTP 500 for "@scope/tool".',
                          self.prepare(npm))
            del registry.statuses["/%40scope%2Ftool"]
            registry.routes["/%40scope%2Ftool"] = json.dumps({"versions": {"1.0.0": {"dist": dist}}}).encode()
            error = self.prepare({**npm, "version": "2.0.0"})
            self.assertIn('Unable to acquire @scope/tool@2.0.0 for the build: npm package "@scope/tool@2.0.0" has no '
                          'version or dist-tag matching "2.0.0".', error)
            self.assertIn("Pass an exact published version or a valid dist-tag (e.g. latest, next).", error)
            registry.statuses[tarball] = 404
            error = self.prepare(npm)
            self.assertIn(label + 'Could not download npm tarball for "@scope/tool": Couldn\'t download tool-1.0.0.tgz '
                          "from https://registry.npmjs.org: the origin returned HTTP 404.", error)
            self.assertIn(network, error)
            del registry.statuses[tarball]
            error = self.prepare(npm)
            self.assertIn(label + "npm tarball @scope/tool@1.0.0 failed sha512 integrity verification.", error)
            self.assertIn("The downloaded tarball does not match the registry integrity; retry or report the package.",
                          error)
        self.assertFalse(self.builds())

    def test_image_reuse_does_not_need_the_source_cache(self) -> None:
        self.plan["services"]["web"]["artifact"]["digest"] = "sha256:" + "f" * 64
        socket = self.home / "e.sock"
        with Engine(str(socket)) as engine, self.peer() as origin:
            worker = threading.Thread(target=engine.serve_forever, args=(0.01,))
            worker.start()
            try:
                command = self.command(self.file(origin.url + "/file"))
                command[2] = socket
                cold = subprocess.run(command, env=self.env, text=True, capture_output=True, timeout=10)
                self.assertEqual(cold.returncode, 0, cold)
                _ = self.sources.rename(self.home / "saved")
                warm = subprocess.run(command, env=self.env, text=True, capture_output=True, timeout=10)
                self.assertEqual(warm.returncode, 0, warm)
                self.assertEqual(len(origin.requests), 1)
                self.assertFalse(self.sources.exists())
                self.assertEqual(sum(row["path"].endswith("/build") for row in engine.requests), 1)
            finally:
                engine.shutdown()
                worker.join()

    def test_git_snapshot_and_file_leases_live_until_cancel(self) -> None:
        commit = "a" * 40
        tree = self.sources / "git" / commit / "tree"
        (tree / "bin").mkdir(parents=True)
        _ = (tree / "bin/tool").write_bytes(b"xyz")
        (tree / "bin/tool").chmod(0o755)
        digest = hashlib.sha256(b'["bin","dir",false,0]\0["bin/tool","file",true,3]\0xyz').hexdigest()
        _ = (tree.parent / "entry.json").write_text(json.dumps({
            "kind": "git", "version": 1, "format": 1, "id": commit, "treeDigest": digest,
            "provenance": {"source": "https://example.test/tool.git"},
        }))
        git = {"kind": "git", "contextName": "repo", "destination": "/app", "ref": commit,
               "url": "https://example.test/tool.git"}
        self.engine.scenario = "build-cancel"
        with self.peer() as origin, subprocess.Popen(
            self.command(git, self.file(origin.url + "/tool")), env=self.env, stderr=subprocess.PIPE, text=True,
        ) as child:
            try:
                entered = self.engine.start_entered.wait(5)
                leases = list(self.sources.glob(".leases/*.json"))
            finally:
                child.terminate()
                _, error = child.communicate(timeout=5)
            self.assertTrue(entered, error)
            self.assertEqual(len(leases), 2)
            self.assertEqual(child.returncode, 130, error)
            self.assertFalse(list(self.sources.glob(".leases/*")))
        upload, = self.builds()
        with open_tar(fileobj=BytesIO(upload)) as tar:
            self.assertTrue(tar.getmember(".lando-trees/repo/bin").isdir())
            tool = tar.getmember(".lando-trees/repo/bin/tool")
            self.assertEqual(tool.mode, 0o755)
            self.assertEqual(content(tar, tool.name), b"xyz")
            self.assertIn(b'COPY [".lando-trees/repo/","/app/"]', content(tar, "Dockerfile"))

    def test_exact_npm_checks_cached_package_file_before_upload(self) -> None:
        registry = "https://registry.npmjs.org/"
        key = hashlib.sha256("\0".join((registry, "@scope/tool", "1.0.0")).encode()).hexdigest()
        sha = hashlib.sha256(archive({"package/tool": b"abc"})).hexdigest()
        tree = self.sources / "archive" / sha / "tree"
        (tree / "package").mkdir(parents=True)
        _ = (tree / "package/tool").write_bytes(b"abc")
        (tree / "package/tool").chmod(0o755)
        digest = hashlib.sha256(b'["package","dir",false,0]\0["package/tool","file",true,3]\0abc').hexdigest()
        _ = (tree.parent / "entry.json").write_text(json.dumps({
            "kind": "archive", "version": 1, "format": 2, "id": sha, "treeDigest": digest,
            "provenance": {"source": registry},
        }))
        _ = (self.sources / f"npm-{key}").write_text(json.dumps({"version": 1, "data": {
            "name": "@scope/tool", "version": "1.0.0", "registry": registry, "sha256": sha,
        }}))
        npm = {"kind": "npm", "name": "@scope/tool", "version": "1.0.0", "contextName": "pkg",
               "destination": "/app", "integrity": {"algorithm": "sha256", "file": "tool", "hex": "0" * 64}}
        self.env["HTTPS_PROXY"] = "http://127.0.0.1:1"
        error = self.prepare(npm)
        self.assertIn("Authored sha256 digest mismatch for @scope/tool@1.0.0 (tool).", error)
        self.assertIn("Check the published bytes and correct the project package-manager pin before retrying.", error)
        self.assertFalse(self.builds())
        npm["integrity"] = {"algorithm": "sha256", "file": "tool", "hex": ABC}
        self.assertIn("image.build", self.prepare(npm))
        upload, = self.builds()
        with open_tar(fileobj=BytesIO(upload)) as tar:
            self.assertEqual(content(tar, ".lando-trees/pkg/package/tool"), b"abc")

    def test_validate_all_inputs_before_fetch_and_refuse_host_git(self) -> None:
        git = {"kind": "git", "contextName": "repo", "destination": "/bin", "url": "ssh://git@example.test/tool"}
        with self.peer() as origin:
            source = self.file(origin.url + "/file")
            self.assertIn("InvalidPlan", self.prepare(source, git))
            self.assertIn("ArtifactBuild", self.prepare(source, {**git, "url": "https://user@example.test/repo"}))
            self.assertFalse(origin.requests)
        self.assertIn("This repository needs host Git", self.prepare(git))
        self.assertFalse(self.builds())

    def test_private_git_does_not_prompt_or_reuse_credentials(self) -> None:
        with self.peer() as origin:
            git = {"kind": "git", "contextName": "repo", "destination": "/app", "url": origin.url + "/private.git"}
            self.assertIn("This repository needs host Git", self.prepare(git))
            request, = origin.requests
            self.assertNotIn("Authorization", request[1])
        self.assertFalse(self.builds())

    def test_cancelling_a_second_download_releases_the_first_lease(self) -> None:
        with self.peer() as origin:
            second = {**self.file(origin.url + "/stall"), "contextName": "second",
                      "path": "/bin/second", "sha256": "c" * 64}
            with subprocess.Popen(self.command(self.file(origin.url + "/tool"), second),
                                  env=self.env, stderr=subprocess.PIPE, text=True) as child:
                try:
                    entered = origin.stall.wait(3)
                    leases = list(self.sources.glob(".leases/*.json"))
                finally:
                    child.terminate()
                    _, error = child.communicate(timeout=3)
                self.assertTrue(entered, error)
                self.assertEqual(len(leases), 1)
                self.assertEqual(child.returncode, 130, error)
        self.assertFalse(list(self.sources.glob(".leases/*")))
        self.assertFalse(list(self.sources.glob(".staging-*")))
        self.assertFalse(self.builds())


if __name__ == "__main__":
    _ = unittest.main(argv=[sys.argv[0]])
