"""Exercise the Linux publication boundary independently of the Blood planner."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

OK, TARGET, PLAN = range(3)
LANDO = b".lando.yml\0name: example\n\0"
FILES = b"dir/a\0first\0dir/b\0second\0empty\0\0"


class PublicationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        build = tempfile.TemporaryDirectory()
        cls.addClassCleanup(build.cleanup)
        lib = Path(build.name) / "publish.so"
        source = Path(__file__).resolve().parent / "app/publish.c"
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-shared",
                        "-fPIC", source, "-o", lib], check=True)
        cls.publish = ctypes.CDLL(str(lib)).lando_template_publish_v2
        pair = [ctypes.c_char_p, ctypes.c_size_t]
        cls.publish.argtypes = pair * 2 + [ctypes.c_uint64, ctypes.c_uint64]
        cls.publish.restype = ctypes.c_uint64

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)

    def create(self, target=b"example", plan=FILES, dry=0, allow=0):
        return self.publish(target, len(target), plan, len(plan), dry, allow)

    def test_landofile_requires_explicit_grant_in_every_mode(self):
        for dry in (0, 1, 2):
            for flag in (0, 2, 2**64 - 1):
                self.assertEqual(self.create(plan=LANDO, dry=dry, allow=flag), PLAN)
        for dry in (1, 2):
            self.assertEqual(self.create(plan=LANDO, dry=dry, allow=1), OK)
        self.assertEqual(os.listdir(), [])
        previous = os.umask(0o077)
        try:
            self.assertEqual(self.create(plan=FILES + LANDO, allow=1), OK)
        finally:
            os.umask(previous)
        root = Path("example")
        self.assertEqual((root / ".lando.yml").read_bytes(), b"name: example\n")
        self.assertEqual((root / ".lando.yml").stat().st_mode & 0o777, 0o644)
        self.assertEqual((root / "dir/a").read_bytes(), b"first")
        self.assertEqual((root / "dir/b").read_bytes(), b"second")
        self.assertEqual((root / "empty").read_bytes(), b"")

    def test_grant_excludes_other_paths_and_unsafe_components(self):
        for path in (b".lando.yml/a", b"sub/.lando.yml", b".LANDO.yml", b".lando.yaml",
                     b".lando.ts", b".lando.lock.yml", b".lando.stop", b".lando/scripts",
                     b".git/config", b".env", b".hidden/file", b"dir/.secret", b"../file",
                     b"a/..", b"./file", b"a/b/c", b"a//b", b"a\\b", b"/abs", b"a:b",
                     b"a.", b"b ", b"con.txt", b"sub/COM1", b"x" * 256, b"a\x7f", b"a\xff"):
            with self.subTest(path=path):
                self.assertEqual(self.create(plan=LANDO + path + b"\0x\0", allow=1), PLAN)
        self.assertEqual(os.listdir(), [])

    def test_rejects_invalid_plans_before_publication(self):
        too_many = b"".join(str(i).encode() + b"\0x\0" for i in range(17))
        for plan in (b"", b"a", b"a\0", b"a\0b", b"\0b\0", LANDO * 2, FILES * 2,
                     FILES + b"dir\0x\0", b"dir\0x\0" + FILES, too_many):
            self.assertEqual(self.create(plan=plan, allow=1), PLAN)
        self.assertEqual(os.listdir(), [])

    def test_rejects_destination_and_output_controls(self):
        for code in range(32):
            name = b"bad" + bytes([code]) + b"name"
            self.assertEqual(self.create(target=name, allow=1), TARGET)
            self.assertEqual(self.create(plan=name + b"\0x\0", allow=1), PLAN)
        for target in (b"", b".", b"..", b".lando.yml", b"sub/site", b"/site", b"sub\\site",
                       b".Git", b"lpt1", b"x" * 256, b"a\x80"):
            self.assertEqual(self.create(target=target, allow=1), TARGET)
        self.assertEqual(os.listdir(), [])
        self.assertEqual(self.create(target=b'My "Hugo" site\x7f'), OK)

    def test_reserved_ancestors(self):
        root = Path.cwd()
        for name in (".GiT", "a/.git/b", ".lando/SCRIPTS", "b/.LANDO/scripts/c"):
            folder = root / name
            folder.mkdir(parents=True)
            os.chdir(folder)
            self.assertEqual(self.create(plan=LANDO, allow=1), TARGET)
            self.assertEqual(os.listdir(), [])
        os.chdir(root / ".lando")
        self.assertEqual(self.create(target=b"scripts", allow=1), TARGET)

    def test_refuses_existing_targets_and_symlinks(self):
        Path("empty").mkdir()
        Path("kept").write_bytes(b"keep")
        Path("link").symlink_to("empty")
        Path("dangling").symlink_to("missing")
        for target in (b"empty", b"kept", b"link", b"dangling"):
            self.assertEqual(self.create(target, LANDO, allow=1), TARGET)
        self.assertEqual(Path("kept").read_bytes(), b"keep")
        self.assertFalse(Path("missing").exists())
        self.assertEqual(os.listdir("empty"), [])

    def test_concurrent_publication_has_one_winner(self):
        with ThreadPoolExecutor(max_workers=8) as pool:
            outcomes = list(pool.map(lambda _: self.create(), range(32)))
        self.assertEqual(outcomes.count(OK), 1)
        self.assertEqual(outcomes.count(TARGET), 31)
        self.assertEqual(os.listdir(), ["example"])
        self.assertEqual(Path("example/dir/a").read_bytes(), b"first")


if __name__ == "__main__":
    unittest.main()
