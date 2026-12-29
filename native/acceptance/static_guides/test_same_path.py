import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import same_path as s

from gate import manifest  # isort: skip

CASE = {
    "name": "path",
    "steps": [{"kind": "Run", "props": {"command": "lando /proc/self/exe"}}],
}


class LayoutTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.ref = self.root / "reference"
        self.ref.mkdir()
        self.exe = self.ref / "lando"
        shutil.copy2("/usr/bin/readlink", self.exe)
        self.private = self.root / "private"
        self.private.mkdir(mode=0o700)
        self.assets = manifest(self.exe, self.ref)
        pin = patch.object(s.g, "REFERENCE", s.g.digest(self.exe))
        pin.start()
        self.addCleanup(pin.stop)

    def reference(self):
        return s.run_side("reference", self.ref, self.assets, self.private, [CASE], {})

    def test_real_executable_path_and_generic_notices(self):
        stage = self.root / "generic"
        notices = stage / "licenses/blood"
        notices.mkdir(parents=True)
        generic = stage / "lando-linux-x64"
        shutil.copy2(self.exe, generic)
        pins = {}
        for name in s.NOTICES:
            (notices / name).write_text(name)
            pins[name] = s.g.digest(notices / name)
        original = s.package(stage)
        fixture = self.private / "fixture"
        a, b = (s.g.observe(exe, CASE, fixture, {})[0] for exe in (self.exe, generic))
        self.assertEqual(s.g.classify(a, b), "different")
        rows, ref = self.reference()
        with patch.dict(s.NOTICES, pins):
            copies, candidate = s.run_side(
                "candidate", stage, manifest(generic, stage), self.private, [CASE], {}
            )
        self.assertEqual(s.g.classify(rows[0][0], copies[0][0]), "exact")
        self.assertEqual(ref["executable"], candidate["executable"])
        self.assertEqual(rows[0][0]["stdout"], ref["executable"] + "\n")
        self.assertEqual(candidate["before"], candidate["after"])
        self.assertEqual(len(candidate["after"]), 7)
        self.assertEqual(s.package(stage), original)
        self.assertFalse(any(self.private.iterdir()))

    def test_missing_notices(self):
        with self.assertRaisesRegex(ValueError, "notices"):
            s.run_side("candidate", self.ref, self.assets, self.private, [CASE], {})

    def test_stray_directory_and_link(self):
        extra = self.ref / "extra"
        extra.mkdir()
        with self.assertRaisesRegex(ValueError, "contents"):
            self.reference()
        extra.rmdir()
        extra.symlink_to(self.exe)
        with self.assertRaisesRegex(ValueError, "Non-regular"):
            self.reference()

    def test_copy_checked_before_execution(self):
        copy = shutil.copytree

        def incorrect(*args, **kwargs):
            dest = copy(*args, **kwargs)
            (dest / "lando").chmod(0o711)

        with (
            patch.object(shutil, "copytree", incorrect),
            patch.object(s.g, "observe") as observe,
        ):
            with self.assertRaisesRegex(ValueError, "Incorrect staged copy"):
                self.reference()
            observe.assert_not_called()

    def test_mutation_after_execution(self):
        original = s.package(self.ref)
        for change in (
            lambda exe: exe.chmod(0o711),
            lambda exe: exe.write_bytes(b"x" * exe.stat().st_size),
            lambda exe: (exe.parent / "link").symlink_to(exe),
            lambda exe: (exe.parent / "extra").touch(),
            lambda exe: (exe.parent.parent / "spill").touch(),
        ):
            with (
                self.subTest(change=change),
                patch.object(
                    s.g,
                    "observe",
                    side_effect=lambda exe, *_, mutate=change: mutate(exe),
                ),
            ):
                with self.assertRaises(ValueError):
                    self.reference()
                self.assertEqual(original, s.package(self.ref))
                shutil.rmtree(self.private)
                self.private.mkdir(mode=0o700)
