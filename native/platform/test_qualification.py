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

        log = check(reply(b"lando-completion 1 none\nstart\n"))
        with self.assertRaisesRegex(SystemExit, "platform mismatch on win32-x64"):
            check(reply(b"lando-completion 1 none\nstart\n"), "windows-x64")
        self.assertIn("protocol header smoke passed", log)
        with self.assertRaises(SystemExit):
            check(reply(b"unexpected output"))


if __name__ == "__main__":
    unittest.main()
