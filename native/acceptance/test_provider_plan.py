import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from provider_plan import GUIDE, plan, stage_provider


class ProviderPlanTests(unittest.TestCase):
    def test_plan_never_runs_live(self):
        report = plan()
        self.assertEqual(report["synthetic"]["status"], "not-run")
        live = report["live"]
        self.assertEqual(live["status"], "unverified")
        self.assertEqual(len(live["verify"]), 14)
        self.assertIn("lando start", live["verify"][0])
        self.assertIn("dataVolumesRemoved", live["verify"][-1])
        self.assertIn("lando destroy -y --volumes", live["cleanup"])

    def test_changed_guide_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            guide = Path(tmp) / GUIDE
            guide.parent.mkdir()
            guide.write_text("different guide")
            with self.assertRaises(ValueError):
                plan(Path(tmp))


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "provider"
        self.target = self.root.parent / "stage"
        self.root.mkdir()
        self.members = ["lib", "probe", "fixture", "disposable", "schedule"]
        (self.root / "workspace.blood").write_text(
            'Workspace { toolchain: "0.0.26", members: ' + json.dumps(self.members) + " }\n"
        )
        (self.root / "test_fixture.py").touch()
        for name in [*self.members, "unlisted"]:
            folder = self.root / name
            folder.mkdir()
            (folder / "package.blood").write_text(f'Package {{ name: "{name}" }}\n')
            (folder / "source.blood").write_text(f"namespace {name}\n")
        (self.root / "lib/transport.c").touch()
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)

    def test_expanded_members_exclude_generated_files(self):
        (self.root / "fixture/generated.blood").touch()
        (self.root / "fixture/.blood").mkdir()
        (self.root / "fixture/.blood/obj").touch()
        self.assertEqual(stage_provider(self.root, self.target), self.members)
        for name in self.members:
            self.assertTrue((self.target / name / "source.blood").is_file())
        self.assertTrue((self.target / "lib/transport.c").is_file())
        for path in ("unlisted", "fixture/generated.blood", "fixture/.blood", ".git"):
            self.assertFalse((self.target / path).exists())

    def test_missing_declared_member(self):
        (self.root / "schedule").rename(self.root / "absent")
        with self.assertRaisesRegex(ValueError, "schedule"):
            stage_provider(self.root, self.target)

    def test_symlinked_member(self):
        path = self.root / "disposable"
        path.rename(self.root / "outside")
        path.symlink_to(self.root / "outside")
        with self.assertRaisesRegex(ValueError, "disposable"):
            stage_provider(self.root, self.target)

    def test_symlinked_source(self):
        path = self.root / "fixture/source.blood"
        path.unlink()
        path.symlink_to(self.root / "unlisted/source.blood")
        with self.assertRaisesRegex(ValueError, "fixture/source.blood"):
            stage_provider(self.root, self.target)

    def test_member_traversal(self):
        manifest = self.root / "workspace.blood"
        manifest.write_text(manifest.read_text().replace('"lib"', '"../lib"'))
        with self.assertRaisesRegex(ValueError, "Unsafe provider member"):
            stage_provider(self.root, self.target)
