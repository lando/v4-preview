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
import toolchain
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
            publish = root / ".local/templates/publish.c"
            preview = publish.with_name("darwin_preview.h")
            for path in (staged, source, other, publish, preview):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"one\r\ntwo\n")
            product.normalize_generated(root)
            self.assertEqual(staged.read_bytes(), b"one\ntwo\n")
            self.assertEqual(publish.read_bytes(), b"one\ntwo\n")
            self.assertEqual(preview.read_bytes(), b"one\ntwo\n")
            for path in (source, other):
                self.assertEqual(path.read_bytes(), b"one\r\ntwo\n")

    def test_changed_lock_blocks_fetch(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(product.subprocess, "run") as run:
            root = Path(tmp) / "source"
            root.mkdir()
            (root / "package.lock").write_bytes(b"unreviewed")
            with self.assertRaisesRegex(SystemExit, "SHA-256 mismatch"):
                product.fetch_packages(root, root / "cache")
            run.assert_not_called()

    def test_linux_raw_preflight_uses_target_driver(self):
        env = {"BLOOD_CC": "cross-clang", "CPATH": "/host-headers"}
        workspace = Path("source with spaces").resolve()
        driver = str(workspace / "sdk" / "cross-clang")
        with patch.object(toolchain.shutil, "which", return_value=driver), \
                patch.object(toolchain.subprocess, "run", return_value=CompletedProcess([], 0)) as run:
            toolchain.check_linux_raw(workspace, "linux-arm64", env)
            args, kwargs = run.call_args
            self.assertEqual(args[0], [
                env["BLOOD_CC"], "--target=aarch64-unknown-linux-gnu", "-O3", "-fsyntax-only",
                "-include", workspace / "cli/raw_observation.c", "-x", "c", "-",
            ])
            self.assertEqual(env["BLOOD_CC"], driver)
            self.assertNotIn("CPATH", kwargs["env"])
            self.assertIn("defined(__aarch64__)", kwargs["input"])
            self.assertIn("#ifndef RAW_LINUX", kwargs["input"])
            run.return_value = CompletedProcess([], 1)
            with self.assertRaisesRegex(SystemExit, "failed for linux-arm64"):
                toolchain.check_linux_raw(workspace, "linux-arm64", env)

    def test_linux_product_build_isolates_compiled_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp).resolve() / "workspace"
            workspace.mkdir()
            locked = str(workspace.parent / "locked packages")
            old_cache = str(workspace.parent / "old cache")
            env = {"BLOOD_CACHE_DIR": old_cache, "BLOOD_OBJ_CACHE": old_cache, "BLOOD_PKG_CACHE": locked}
            caches = []

            def build_binary(argv, *, cwd, env, check):
                self.assertEqual(argv[1], "--db")
                cache = Path(argv[2])
                self.assertEqual(env["BLOOD_CACHE_DIR"], old_cache)
                self.assertTrue(cache.is_dir())
                self.assertFalse(cache.is_relative_to(workspace))
                self.assertFalse(any(cache.iterdir()))
                self.assertNotIn("BLOOD_OBJ_CACHE", env)
                self.assertEqual(env.get("BLOOD_PKG_CACHE"), expected_pkg_cache)
                caches.append(cache)
                argv[-1].write_bytes(b"synthetic binary")

            with patch.multiple(toolchain, NOTICES={}, check_version=lambda exe: None,
                                check_linux_raw=lambda *args: None, check_machine=lambda *args: None,
                                linker_note=lambda binary: "fixture"), \
                    patch.object(toolchain, "host", return_value="linux-x64"), \
                    patch.object(toolchain, "compiler_env", side_effect=env.copy), \
                    patch.object(toolchain.subprocess, "run", side_effect=build_binary) as run, \
                    redirect_stdout(io.StringIO()):
                expected_pkg_cache = locked
                toolchain.build(workspace, "lando.main", "linux-x64", workspace / "installed")
                self.assertEqual(run.call_count, 1)
                self.assertFalse(caches[0].exists())
                del env["BLOOD_PKG_CACHE"]
                expected_pkg_cache = None
                toolchain.build(workspace, "lando.main", "linux-x64", workspace / "default-cache")
                self.assertEqual(run.call_count, 2)
                self.assertFalse(caches[1].exists())

    def test_darwin_package_deployment(self):
        def command(platform=1, minos=0xF0000, tools=0, records=b""):
            return struct.pack("<IIIIII", 0x32, 24 + len(records), platform, minos, 0xF0500, tools) + records

        expected = command()
        malformed = "Malformed or ambiguous Mach-O"
        cases = (
            ((), "Missing Mach-O LC_BUILD_VERSION"),
            ((expected,), None),
            ((command(tools=1, records=struct.pack("<II", 3, 0x120000)),), None),
            ((command(tools=1),), malformed),
            ((command(minos=0xE0400),), r"platform 1, minos 14\.4\.0"),
            ((command(minos=0xF0100),), r"platform 1, minos 15\.1\.0"),
            ((command(platform=2),), r"platform 2, minos 15\.0\.0"),
            ((expected, expected), malformed),
            ((expected, struct.pack("<IIII", 0x24, 16, 0xF0000, 0)), malformed),
            ((expected[:-1],), malformed),
        )
        for target, cpu in (("darwin-x64", 0x1000007), ("darwin-arm64", 0x100000C)):
            for commands, error in cases:
                with self.subTest(target=target, commands=commands), tempfile.TemporaryDirectory() as tmp:
                    workspace = Path(tmp)
                    out = workspace / "installed"
                    data = b"".join(commands)
                    header = struct.pack("<IIIIIIII", 0xFEEDFACF, cpu, 0, 2, len(commands), len(data), 0, 0)

                    def compile_fixture(argv, *, cwd, env, check):
                        self.assertEqual(env["MACOSX_DEPLOYMENT_TARGET"], "15.0")
                        argv[-1].write_bytes(header + data)
                        toolchain.check_machine(argv[-1], target)

                    with patch.multiple(toolchain, NOTICES={}, check_version=lambda exe: None), \
                            patch.object(toolchain.subprocess, "run", side_effect=compile_fixture), \
                            redirect_stdout(io.StringIO()):
                        if error is None:
                            self.assertTrue(toolchain.build(workspace, "lando.main", target, out).is_file())
                        else:
                            with self.assertRaisesRegex(SystemExit, error):
                                toolchain.build(workspace, "lando.main", target, out)
                            self.assertFalse(out.exists())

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
