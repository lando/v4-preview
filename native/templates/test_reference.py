"""Optional reference gate. Set LANDO_TEMPLATE_REFERENCE to an absolute CLI path."""
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest

REFERENCE = os.environ.get("LANDO_TEMPLATE_REFERENCE")
NATIVE = Path(__file__).resolve().parent / "dist/templates"


def variants():
    yield "node-postgres", ()
    for database in ("postgres", "sqlite"):
        yield "rails", (f"--answer=database={database}",)
    for node in ("lts", "22", "24", "26"):
        for redis in ("false", "true"):
            yield "mean", (f"--answer=node={node}", f"--answer=redis={redis}")


def snapshot(root):
    tree = {}
    for path in root.rglob("*"):
        mode = path.lstat().st_mode
        if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
            raise AssertionError(f"Unexpected output type at {path}")
        tree[path.relative_to(root)] = (mode, path.read_bytes() if stat.S_ISREG(mode) else None)
    return tree


@unittest.skipUnless(REFERENCE, "Set LANDO_TEMPLATE_REFERENCE to run the differential suite")
class ReferenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not Path(REFERENCE).is_absolute():
            raise ValueError("LANDO_TEMPLATE_REFERENCE must be an absolute executable path")
        if Path(REFERENCE).samefile(NATIVE):
            raise ValueError("Reference and native executable must be different files")

    def invoke(self, cli, work, home, args):
        work.mkdir()
        home.mkdir()
        env = {
            "HOME": str(home),
            "PATH": os.defpath,
            "TMPDIR": str(home),
            "LANDO_USER_CONF_ROOT": str(home / "conf"),
            "LANDO_USER_CACHE_ROOT": str(home / "cache"),
            "LANDO_USER_DATA_ROOT": str(home / "data"),
            "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "plugins"),
            "LANDO_PROVIDER": "disabled",
            "LANDO_TELEMETRY": "0",
        }
        proc = subprocess.run([cli, *args, "--format=json"], cwd=work, env=env,
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=45)
        self.assertEqual(proc.returncode, 0, proc)
        self.assertEqual(proc.stderr, b"")
        wire = json.loads(proc.stdout)
        self.assertIs(wire["ok"], True)
        return wire, snapshot(work)

    def compare(self, *args):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            work = root / "work"
            expected, files = self.invoke(REFERENCE, work, root / "reference-home", args)
            if args[0] == "create" and "--dry-run" not in args:
                self.assertTrue((work / "demo-site/.lando.yml").is_file())
            else:
                self.assertEqual(files, {})
            # Reuse the exact absolute destination without editing the returned JSON.
            work.rename(root / "reference-output")
            actual, emitted = self.invoke(NATIVE, work, root / "native-home", args)
            self.assertEqual(emitted, files)
            # JSON booleans and numbers must remain distinct (True == 1 in Python).
            self.assertEqual(json.dumps(actual, sort_keys=True), json.dumps(expected, sort_keys=True))

    def test_describe(self):
        for template in ("node-postgres", "rails", "mean"):
            with self.subTest(template=template):
                self.compare("templates:describe", template)

    def test_instance_defaults(self):
        for template in ("node-postgres", "rails", "mean"):
            with self.subTest(template=template):
                self.compare("create", template, "demo-site", "--yes", "--name", "yes")

    def test_recipe_plans_and_outputs(self):
        for template, answers in variants():
            for command, flags in (("templates:validate", ()), ("create", ("--yes", "--dry-run")),
                                   ("create", ("--yes",))):
                with self.subTest(template=template, answers=answers, command=command, flags=flags):
                    self.compare(command, template, "demo-site", *flags, *answers)


if __name__ == "__main__":
    unittest.main()
