import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from controls import reference_ok
from gate import HERE, compare, environment, snapshot
from next_cases import install_plugin, next_cases
from summary import coverage


def response(out, code=0):
    return {"code": code, "stdout": out, "stderr": b"", "tree": {}}


class NextTests(unittest.TestCase):
    def setUp(self):
        data = {"recipes": [str(i) for i in range(28)], "templates": [str(i) for i in range(8)]}
        self.cases = {c.name: c for c in next_cases(data, HERE.parents[1])}

    def test_contract_coverage(self):
        self.assertEqual(len(self.cases), 99)
        rows = {name: {"status": "pass"} for name in self.cases}
        summary = coverage(self.cases.values(), rows, set())
        self.assertEqual(summary["contract_counts"], {"pass": 69})
        self.assertEqual(summary["marker_layouts"], {})
        self.assertTrue(all("templates --" not in cmd for c in self.cases.values() for cmd, _ in c.steps))

    def test_absence_only_permitted_for_known_empty_text(self):
        for name, case in self.cases.items():
            self.assertEqual(
                reference_ok(case, 0, response(b"")),
                name in ("selector/merged/absent/text", "selector/merged/out-of-range/text"),
                name,
            )
        case = self.cases["selector/merged/absent/json"]
        result = {"source": "merged", "path": "missing"}

        def rendered():
            return response(
                json.dumps(
                    {"command": "app:config", "apiVersion": "v4", "ok": True, "result": result}
                ).encode()
            )

        self.assertTrue(reference_ok(case, 0, rendered()))
        result["value"] = None
        self.assertFalse(reference_ok(case, 0, rendered()))

    def test_strict_refusal_and_wrong_diagnostic(self):
        case = self.cases["strict/cron/invalid"]
        expected = response(
            b'{"apiVersion":"v4","ok":false,"error":{"_tag":"LandofileWriteValidationError","issues":[{"path":["services","app","schedule",0,"every"]}]}}',
            1,
        )
        self.assertTrue(reference_ok(case, 0, expected))
        self.assertFalse(reference_ok(case, 0, response(expected["stdout"].replace(b"every", b"other"), 1)))
        with tempfile.TemporaryDirectory() as tmp:
            pair = {
                "reference": ([expected], None),
                "candidate": ([response(b"NativeUnsupportedError", 2)], None),
            }
            self.assertEqual(compare(case, pair, Path(tmp))["status"], "unimplemented")
            pair["candidate"] = ([response(b'{"valid":true}')], None)
            self.assertEqual(compare(case, pair, Path(tmp))["status"], "mismatch")

    def test_same_metadata_different_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "data"
            path.write_bytes(b"one")
            before = snapshot(root)
            original = Path.lstat
            metadata = path.lstat()
            path.write_bytes(b"two")
            # Simulate a filesystem that reports identical timestamps for both writes.
            with patch.object(Path, "lstat", lambda p: metadata if p == path else original(p)):
                self.assertNotEqual(snapshot(root), before)

    def test_empty_directory_changes_are_visible(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app"
            root.mkdir(mode=0o700)
            before = snapshot(root)
            root.chmod(0o750)
            self.assertNotEqual(snapshot(root), before)
            root.rmdir()
            self.assertNotEqual(snapshot(root), before)

    def test_registries_and_invalidation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = environment(root)
            for scope in ("system", "user", "app"):
                folder = install_plugin(env, root / "app", scope)
                reg = json.loads((folder / "registry.json").read_text())
                self.assertEqual(reg["@example/fx"]["path"], str(folder / "@example-fx"))
        case = self.cases["installed/app/unregister"]
        self.assertFalse(reference_ok(case, 2, response(case.replies[1])))
        self.assertFalse(reference_ok(case, 3, response(b"lando help --all\nfx:dump")))
