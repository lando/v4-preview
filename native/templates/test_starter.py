"""Build the native starter without running or registering it."""
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

from measure_kit import STARTER


class StarterTests(unittest.TestCase):
    def test_package_only(self) -> None:
        binary = STARTER.parents[1] / "dist/lando"
        with tempfile.TemporaryDirectory() as stage:
            root = Path(stage)
            app = shutil.copytree(STARTER, root / "garden")
            env = {"HOME": stage, "LANDO_TELEMETRY": "0", "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "system")}
            output = subprocess.run([binary, "plugin:build"], env=env, cwd=app,
                                    capture_output=True, timeout=5, check=True)
            self.assertEqual(output.stderr, b"")
            with tarfile.open(json.loads(output.stdout)["path"]) as archive:
                self.assertEqual(archive.getnames(), ["plugin.json", "index.js"])
                for name in archive.getnames():
                    member = archive.extractfile(name)
                    assert member is not None
                    with member:
                        self.assertEqual(member.read(), (STARTER / name).read_bytes())


if __name__ == "__main__":
    unittest.main()
