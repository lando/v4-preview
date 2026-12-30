"""Local Linux x64 fixtures using GCC, Clang, LLD and the pinned Blood notices."""

import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import handoff


def link(*args):
    subprocess.run(args, check=True)


class RevisionTests(unittest.TestCase):
    def test_dirty_native_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            source = repo / "native/cli/main.blood"
            source.parent.mkdir(parents=True)
            source.write_text("tracked")
            git = ["git", "-C", repo, "-c", "core.hooksPath=" + os.devnull]
            link(*git, "init", "--quiet")
            link(*git, "add", "native")
            link(*git, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
                 "commit", "--quiet", "--no-gpg-sign", "-m", "fixture")
            with patch.object(handoff, "HERE", repo / "native/platform"):
                handoff.revision()
                source.write_text("unstaged")
                with self.assertRaisesRegex(SystemExit, "clean checkout"):
                    handoff.revision()
                link(*git, "add", "native")
                with self.assertRaisesRegex(SystemExit, "clean checkout"):
                    handoff.revision()
                # Restoring the working bytes must not conceal a dirty index.
                source.write_text("tracked")
                with self.assertRaisesRegex(SystemExit, "clean checkout"):
                    handoff.revision()

    def test_changed_head_during_verification(self):
        with patch.object(handoff, "revision", side_effect=["a" * 40, "b" * 40]), \
                patch.object(handoff, "fingerprint", return_value="digest"), \
                self.assertRaisesRegex(SystemExit, "Source changed"):
            handoff.consume(Path("fixture"), "darwin-x64", "digest", execute=False)


class HandoffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix="cross fixtures ")
        cls.addClassCleanup(tmp.cleanup)
        d = cls.stage = Path(tmp.name)
        source = d / "main.c"
        source.write_text("int main(void) { return 0; }\n")
        link("clang", "--target=x86_64-apple-macos15", "-c", source, "-o", d / "intel.o")
        link("ld64.lld", "-arch", "x86_64", "-platform_version", "macos", "15.0", "15.5",
             "-e", "_main", d / "intel.o", "-o", d / "intel")
        link("clang", "--target=aarch64-pc-windows-msvc", "-c", source, "-o", d / "win.obj")
        linker = ["lld-link", "/machine:arm64", "/nodefaultlib", d / "win.obj"]
        link(*linker, "/entry:main", "/subsystem:console", f"/out:{d / 'win.exe'}")
        link(*linker, "/dll", "/noentry", f"/out:{d / 'win.dll'}")

    def test_elf(self):
        for flag in ("-pie", "-static-pie", "-no-pie", "-shared", "-c"):
            with self.subTest(flag=flag):
                path = self.stage / "linux"
                link("gcc", flag, self.stage / "main.c", "-o", path)
                if flag in ("-shared", "-c"):
                    with self.assertRaises(SystemExit):
                        handoff.check_machine(path, "linux-x64")
                else:
                    handoff.check_machine(path, "linux-x64")

    def test_cross_images(self):
        for name, target in (("intel.o", "darwin-x64"), ("win.dll", "windows-arm64"),
                             ("win.obj", "windows-arm64"), ("intel", "windows-arm64"),
                             ("win.exe", "darwin-x64")):
            with self.subTest(name=name), self.assertRaises(SystemExit):
                handoff.check_machine(self.stage / name, target)

    def test_native_rehearsal(self):
        target = "linux-x64"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "handoff"
            commit = handoff.revision()
            handoff.build_pair(root, target, commit)
            digest = handoff.fingerprint(root, target, commit)
            for binary in handoff.binaries(root, target):
                binary.chmod(0o644)
            original = os.umask(0o077)
            try:
                handoff.run_installed(root, target, commit, digest)
            finally:
                os.umask(original)

    def test_trusted_handoff(self):
        for name, target in (("intel", "darwin-x64"), ("win.exe", "windows-arm64")):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                probe, cli = handoff.binaries(root, target)
                for binary in (probe, cli):
                    notices = binary.parent / "licenses" / "blood"
                    notices.mkdir(parents=True)
                    shutil.copy(self.stage / name, binary)
                    for notice in handoff.NOTICES:
                        shutil.copy(handoff.HERE / ".local/linux-x64" / notice, notices)
                workspace = handoff.HERE.parent
                licenses = cli.parent / "licenses"
                runpy.run_path(str(workspace / "fetch/stage.py"))["install_notices"](workspace, licenses)
                commit = handoff.revision()
                digest = handoff.fingerprint(root, target, commit)
                handoff.consume(root, target, digest, execute=False)
                with patch.object(handoff, "run_installed") as run:
                    with self.assertRaisesRegex(SystemExit, "Native"):
                        handoff.consume(root, target, digest, execute=True)
                    with patch.object(handoff, "revision", return_value="0" * 40), self.assertRaisesRegex(SystemExit, "SHA"):
                        handoff.consume(root, target, digest, execute=True)
                    run.assert_not_called()
                link_path = root / "alias"
                link_path.symlink_to(cli)
                with self.assertRaisesRegex(SystemExit, "regular"):
                    handoff.consume(root, target, digest, execute=False)
                link_path.unlink()
                with cli.open("ab") as stream:
                    stream.write(b"changed")
                with self.assertRaisesRegex(SystemExit, "SHA"):
                    handoff.consume(root, target, digest, execute=False)
                extra = root / "extra"
                extra.touch()
                with self.assertRaisesRegex(SystemExit, "file set"):
                    handoff.consume(root, target, digest, execute=False)
                (licenses / "blood/LICENSE").write_bytes(b"changed")
                with self.assertRaisesRegex(SystemExit, "notice"):
                    handoff.consume(root, target, digest, execute=False)


if __name__ == "__main__":
    unittest.main()
