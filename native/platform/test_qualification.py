"""Portable regression checks. These do not execute Windows binaries."""

import io
import struct
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

import product
from toolchain import unpack_windows


class QualificationTests(unittest.TestCase):
    def unpack(self, times):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(".blood-proof-mtimes", times)
            archive.writestr("bin/blood.exe", b"fixture")
            for name in ("z", "a"):
                archive.writestr(f"share/blood/std-store/k2-std/abcd/proofs/{name}", b"proof")
        tmp = tempfile.TemporaryDirectory(prefix="proof times ")
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        with zipfile.ZipFile(data) as archive:
            unpack_windows(archive, root)
        return root

    def test_proof_order_and_precision(self):
        ticks = 638700000000000001
        root = self.unpack(struct.pack("<qq", ticks, ticks + 1))
        self.assertFalse((root / ".blood-proof-mtimes").exists())
        proofs = root / "share/blood/std-store/k2-std/abcd/proofs"
        self.assertEqual((proofs / "z").stat().st_mtime_ns, 1734403200000000100)
        self.assertEqual((proofs / "a").stat().st_mtime_ns, 1734403200000000200)

    def test_inconsistent_metadata(self):
        for metadata in (b"", bytes(8), bytes(16), bytes(24)):
            with self.subTest(length=len(metadata)), self.assertRaises(SystemExit):
                self.unpack(metadata)

    def test_staged_app_newlines(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "cli").mkdir()
            for name in ("catalog", "routes", "stamp"):
                (root / "cli" / f"{name}.blood").touch()
            staged = root / ".local/app/input.blood"
            source = root / "app/package.blood"
            other = staged.with_name("package.lock")
            for path in (staged, source, other):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"one\r\ntwo\n")
            product.normalize_generated(root)
            self.assertEqual(staged.read_bytes(), b"one\ntwo\n")
            for path in (source, other):
                self.assertEqual(path.read_bytes(), b"one\r\ntwo\n")

    def test_changed_lock_blocks_fetch(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(product.subprocess, "run") as run:
            root = Path(tmp)
            (root / "package.lock").write_bytes(b"unreviewed")
            with self.assertRaisesRegex(SystemExit, "SHA-256 mismatch"):
                product.fetch_yaml(root, root / "cache")
            run.assert_not_called()

    def test_help_and_completion(self):
        def reply(stdout, status=0, stderr=b""):
            return CompletedProcess([], status, stdout, stderr)

        def check(completion, target="linux-x64"):
            replies = [
                reply(f"{product.STAMP}\n".encode()), reply(product.VERSION_HELP),
                reply(f"Lando  {product.STAMP}  linux-x64\n\nCOMMON\n".encode()),
                reply(b'{"result":{"platform":"linux"}}\n'), completion,
            ]
            with patch.object(product, "host", return_value=target), \
                    patch.object(product.subprocess, "run", side_effect=replies), \
                    redirect_stdout(io.StringIO()) as log:
                product.smoke(Path("fixture.exe"), Path("fixture dir"))
                return log.getvalue()

        expected = b"lando-completion 1 none\nstart\tStart the current Lando app.\n"
        self.assertIn("Bash start completion matched byte-for-byte", check(reply(expected)))
        with self.assertRaisesRegex(SystemExit, "platform mismatch on win32-x64"):
            check(reply(expected), "windows-x64")
        for result in (reply(b"lando-completion 1 none\n"), reply(b"lando-completion 1 none\nstart\n"),
                       reply(expected + b"extra\n"), reply(expected, 2), reply(expected, stderr=b"warning")):
            with self.subTest(result=result), self.assertRaisesRegex(SystemExit, "Unexpected bash"):
                check(result)


if __name__ == "__main__":
    unittest.main()
