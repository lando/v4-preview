"""Synthetic qualification guards. Does not execute ARM binaries."""

import io
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import arm64


class GuardTests(unittest.TestCase):
    def test_native_runner(self):
        for target, system, arch in [("darwin-arm64", "macOS", "arm64"), ("linux-arm64", "Linux", "aarch64")]:
            env = dict(QUALIFICATION_RUNNER="github-hosted", RUNNER_ARCH="ARM64",
                       RUNNER_OS=system, GITHUB_SHA="a" * 40)
            with self.subTest(target=target), patch.dict(os.environ, env, clear=True), \
                    patch.object(arm64.platform, "machine", return_value=arch) as machine, \
                    patch.object(arm64.toolchain, "host", return_value=target), \
                    patch.object(arm64, "output", return_value=env["GITHUB_SHA"]), \
                    patch.object(Path, "cwd", return_value=Path("Lando test")), redirect_stdout(io.StringIO()):
                arm64.verify_runner(target)
                with patch.dict(os.environ, GITHUB_SHA="b" * 40), self.assertRaisesRegex(SystemExit, "commit"):
                    arm64.verify_runner(target)
                machine.return_value = "x86_64"
                with self.assertRaisesRegex(SystemExit, "architecture"):
                    arm64.verify_runner(target)

    def test_linux_tools(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, RUNNER_TOOL_CACHE=tmp), \
                patch.object(arm64.shutil, "which", return_value="/usr/bin/clang-18"), \
                patch.object(arm64, "output") as output, redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(SystemExit, "Node 24"):
                arm64.tools("linux-arm64")
            node = Path(tmp) / "node/24.24.0/arm64/bin/node"
            node.parent.mkdir(parents=True)
            node.touch()
            replies = ["arm64:24", "v24.24.0", "glibc 2.39"]
            output.side_effect = [*replies, "aarch64-unknown-linux-musl"]
            with self.assertRaisesRegex(SystemExit, "Clang target"):
                arm64.tools("linux-arm64")
            output.side_effect = [*replies, "aarch64-pc-linux-gnu", "clang version 18"]
            arm64.tools("linux-arm64")
            self.assertEqual(os.environ["BLOOD_CC"], "/usr/bin/clang-18")
            self.assertEqual(os.environ["PATH"].split(os.pathsep)[0], str(node.parent))

    def test_glibc_versions(self):
        with patch.object(arm64.sys, "platform", "linux"), patch.object(arm64, "output") as readelf, \
                redirect_stdout(io.StringIO()) as log:
            readelf.return_value = "Name: GLIBC_2.9\nName: GLIBC_2.27"
            arm64.requirements(Path("fixture"))
            self.assertIn("version: 2.27", log.getvalue())
            readelf.return_value = ""
            with self.assertRaisesRegex(SystemExit, "glibc"):
                arm64.requirements(Path("fixture"))

    def test_deployment_target(self):
        with patch.object(arm64.sys, "platform", "darwin"), patch.object(arm64, "output") as vtool, \
                redirect_stdout(io.StringIO()):
            vtool.return_value = "    minos 15.0\n    sdk 15.5"
            arm64.requirements(Path("fixture"))
            vtool.return_value = "    minos 15.1\n    sdk 15.0"
            with self.assertRaisesRegex(SystemExit, "deployment"):
                arm64.requirements(Path("fixture"))


if __name__ == "__main__":
    unittest.main()
