"""Native Darwin admission checks using private fixtures."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform == "darwin", "requires Darwin filesystem and ACL APIs")
class DarwinPreview(unittest.TestCase):
    def test_admission(self):
        with tempfile.TemporaryDirectory(prefix="lando-preview-", dir="/private/tmp") as tmp:
            root = Path(tmp).resolve()
            source = root / "probe.c"
            source.write_text(
                '#include "darwin_preview.h"\n'
                'int main(int argc, char **argv) {\n'
                '    return argc == 3 && darwin_owned_preview(argv[1], argv[2]) ? 0 : 1;\n'
                '}\n'
            )
            probe = root / "probe"
            subprocess.run(
                ["xcrun", "clang", "-Wall", "-Wextra", "-Werror", "-I",
                 Path(__file__).resolve().parent, source, "-o", probe],
                check=True, timeout=30,
            )
            cwd = root / "project"
            cwd.mkdir(mode=0o700)

            def check(admitted, name="my-site", *, directory=cwd, expected=None):
                def snapshot():
                    return {p.name: (s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                            for p in [directory, *directory.iterdir()] for s in [p.lstat()]}

                before = snapshot()
                status = subprocess.run(
                    [probe, directory if expected is None else expected, name], cwd=directory,
                    stdin=subprocess.DEVNULL, timeout=10,
                ).returncode
                self.assertEqual(snapshot(), before)
                self.assertEqual(status, 0 if admitted else 1)

            check(True)
            check(False, expected=root)
            check(False, "../my-site")
            occupied = cwd / "MY-SITE"
            occupied.touch()
            check(False)
            check(False, "MY-SITE")
            occupied.unlink()
            (cwd / "my-site").symlink_to("missing")
            check(False)
            (cwd / "my-site").unlink()
            child = cwd / "child"
            child.mkdir(mode=0o700)
            subprocess.run(["/bin/chmod", "+a", "everyone deny delete", cwd],
                           check=True, timeout=10)
            try:
                check(False)
                check(False, directory=child)
            finally:
                subprocess.run(["/bin/chmod", "-N", cwd], check=True, timeout=10)
            cwd.chmod(0o722)
            try:
                check(False)
                check(False, directory=child)
            finally:
                cwd.chmod(0o700)


if __name__ == "__main__":
    unittest.main()
