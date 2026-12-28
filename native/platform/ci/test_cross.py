"""Local checks for the proposed same-run handoff. No GitHub calls or artifacts."""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import cross


class RunnerTests(unittest.TestCase):
    def test_guards(self):
        for target, mode, system, arch in (
            ("windows-arm64", "build", "Windows", "X64"),
            ("windows-arm64", "execute", "Windows", "ARM64"),
            ("darwin-x64", "build", "macOS", "ARM64"),
            ("darwin-x64", "execute", "macOS", "X64"),
        ):
            env = dict(QUALIFICATION_RUNNER="github-hosted", RUNNER_OS=system, RUNNER_ARCH=arch,
                       GITHUB_SHA="a" * 40, GITHUB_REPOSITORY="lando/v4-preview",
                       GITHUB_REF="refs/heads/blood", ImageVersion="synthetic")
            with self.subTest(target=target, mode=mode), patch.dict(os.environ, env, clear=True), \
                    patch.object(cross.handoff, "revision", return_value=env["GITHUB_SHA"]), \
                    patch.object(Path, "cwd", return_value=Path("Lando test")):
                cross.check_runner(target, mode)
                for key in ("QUALIFICATION_RUNNER", "RUNNER_ARCH", "RUNNER_OS", "GITHUB_SHA",
                            "GITHUB_REPOSITORY", "GITHUB_REF"):
                    with patch.dict(os.environ, {key: "wrong"}), self.assertRaises(SystemExit):
                        cross.check_runner(target, mode)

    def test_separate_digest(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(cross, "check_runner"), \
                patch.object(cross.toolchain, "setup"), patch.object(cross.handoff, "require_native"), \
                patch.object(cross.handoff, "produce", return_value="f" * 64), \
                patch.object(cross.handoff, "consume") as consume:
            root = Path(tmp)
            out = root / "output"
            node = root / "node/24.0.0/arm64/node.exe"
            node.parent.mkdir(parents=True)
            node.touch()
            with patch.dict(os.environ, GITHUB_WORKSPACE=tmp, GITHUB_OUTPUT=str(out),
                            EXPECTED_SHA256="bad", RUNNER_TOOL_CACHE=tmp):
                cross.qualify("windows-arm64", "build")
                self.assertEqual(out.read_text(), "sha256=" + "f" * 64 + "\n")
                with self.assertRaisesRegex(SystemExit, "digest"):
                    cross.qualify("windows-arm64", "execute")
                consume.assert_not_called()
                os.environ["EXPECTED_SHA256"] = "f" * 64
                cross.qualify("windows-arm64", "execute")
                consume.assert_called_once_with(root / "handoff", "windows-arm64", "f" * 64, execute=True)


if __name__ == "__main__":
    unittest.main()
