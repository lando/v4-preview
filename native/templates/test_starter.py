"""Inspect the pinned inert starter with the SDK in a disposable workspace."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from measure_kit import SDK


class StarterTests(unittest.TestCase):
    def test_inspect_only(self):
        data = Path(__file__).with_name("starter").joinpath("greeting.json").read_bytes()
        self.assertEqual(hashlib.sha256(data).hexdigest(), "5742741770390b615e642f61214622767baa3f6b2ba462d3a3ea3faf7bb16ab1")
        with tempfile.TemporaryDirectory() as stage:
            root = Path(stage)
            (root / "sdk").mkdir()
            for path in SDK.glob("*.blood"):
                shutil.copyfile(path, root / "sdk" / path.name)
            (root / "probe").mkdir()
            shutil.copyfile(SDK / "test/main.blood.in", root / "probe/main.blood")
            (root / "workspace.blood").write_text(
                'Workspace { toolchain: "0.0.26", members: ["sdk", "probe"] }\n')
            (root / "probe/package.blood").write_text(
                'Package { name: "probe", caps: [.Env, .Stdio], '
                'deps: [Dep { name: "sdk", caps: [] }], entry: "probe.main" }\n')
            subprocess.run(["blood", "--frozen", "build", "probe.main", "--release", "-o", "check"],
                           check=True, cwd=root, timeout=120)
            output = subprocess.run([root / "check", "inspect", data.removesuffix(b"\n")],
                                    env={}, cwd=root, capture_output=True, timeout=5, check=True)
            self.assertEqual(output.stdout, data)
            self.assertEqual(output.stderr, b"")


if __name__ == "__main__":
    unittest.main()
