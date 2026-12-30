"""Native Darwin admission checks using private fixtures."""
from hashlib import sha256
import json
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


def cli_preview(binary, *, preview_only=True):
    """Check the real installed CLI against the bundled Hugo assets."""
    check = unittest.TestCase()
    assets = Path(__file__).resolve().parents[3] / "templates/hugo/files"
    expected = {p.relative_to(assets).as_posix(): p.read_bytes() for p in assets.rglob("*")
                if p.is_file() and p.suffix != ".tmpl"}
    expected["hugo.toml"] = b"baseURL = '/'\nlocale = 'en-us'\ntitle = \"my-site\"\n"
    check.assertEqual(len(expected), 7)
    receipts = [
        dict(path=name, action="render" if name == "hugo.toml" else "copy", mode="0644",
             replaced=False, existed=False, digest=sha256(body).hexdigest(), byteLength=len(body))
        for name, body in sorted(expected.items())
    ]
    parent = "/private/tmp" if sys.platform == "darwin" else "/tmp"
    with tempfile.TemporaryDirectory(dir=parent, prefix="lando-hugo-preview-") as tmp:
        cwd = Path(tmp).resolve()
        target = cwd / "my-site"
        args = ["create", "hugo", "my-site", "--yes", "--format=json"]
        preview = [*args, "--dry-run"]

        def run(argv, status, **overrides):
            def snapshot():
                return {p.relative_to(cwd): (st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns,
                                               st.st_ctime_ns)
                        for p in [cwd, *cwd.rglob("*")] for st in [p.lstat()]}

            before = snapshot()
            result = subprocess.run(
                [binary, *argv], cwd=cwd, env={"PATH": "/usr/bin:/bin", **overrides},
                stdin=subprocess.DEVNULL, capture_output=True, timeout=10,
            )
            check.assertEqual(snapshot(), before)
            check.assertEqual(result.returncode, status, result)
            check.assertEqual(result.stderr, b"")
            return json.loads(result.stdout)

        report = run(preview, 0)
        check.assertEqual((report["command"], report["ok"]), ("apps:create", True))
        result = report["result"]
        check.assertEqual(result["status"], "planned")
        check.assertEqual(result["destination"], str(target))
        check.assertEqual(result["approval"], dict(requirement="exempt", trustReasons=[], items=[]))
        check.assertEqual(result["files"], receipts)
        run(preview, 2, LANDO_CONFIG__TEMPLATES="unknown")
        target.symlink_to("missing")
        run(preview, 1)
        target.unlink()
        target.mkdir()
        run(preview, 1)
        target.rmdir()
        if preview_only:
            run(args, 1)
            init = run(["init", ".", "--recipe=empty", "--name=shop", "--yes", "--format=json"], 1)
            check.assertEqual(init["error"]["_tag"], "TemplateTargetError")
            alias = cwd / "MY-SITE"
            alias.touch()
            run(preview, 1)
            alias.unlink()
            subprocess.run(["/bin/chmod", "+a", "everyone deny delete", cwd],
                           check=True, timeout=10)
            try:
                run(preview, 1)
            finally:
                subprocess.run(["/bin/chmod", "-N", cwd], check=True, timeout=10)
    print("Installed Hugo dry-run matched seven receipts and preserved private fixture state")


def qualify(binary):
    if sys.platform != "darwin":
        raise SystemExit("Native Darwin runner required")
    subprocess.run([sys.executable, "-I", "-B", __file__], check=True, timeout=60)
    cli_preview(binary)


if __name__ == "__main__":
    unittest.main()
