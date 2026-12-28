import json
import tempfile
import unittest
from hashlib import sha256
from pathlib import Path

from cases import Case, slice_cases
from controls import (
    NOTICES,
    corrupt_tooling,
    index_files,
    missing_notices,
    reference_ok,
    valid_indexes,
)
from gate import compare
from summary import coverage


def observation(out, code=0):
    return {"code": code, "stdout": out, "stderr": b"", "tree": {}}


class SliceTests(unittest.TestCase):
    def test_marker_repetition_and_partial_help(self):
        plan = [
            Case("marker/a", [], {".lando.yml": b"a"}),
            Case("marker/b", [], {".lando.yml": b"b"}),
            Case("help/start", [], contract="help/app:start"),
            Case("help/app:start", [], contract="help/app:start"),
            Case("cli/version", []),
        ]
        rows = {c.name: {"status": "pass"} for c in plan}
        rows["help/start"]["status"] = "unselected"
        summary = coverage(plan, rows, {"cli/version"})
        self.assertEqual(summary["legacy_counts"], {"pass": 1})
        self.assertEqual(summary["functional_cases"], {"pass": 2, "unselected": 1})
        self.assertEqual(summary["contract_counts"], {"pass": 1, "partial": 1})
        self.assertEqual(summary["marker_layouts"], {".lando.yml": {"pass": 2}})
        rows["help/start"]["status"] = "unimplemented"
        self.assertEqual(coverage(plan, rows, set())["contract_counts"], {"pass": 1, "failed": 1})

    def test_lint_exit_and_completion_controls(self):
        lint = Case("lint/bad", [("app:config:lint --format=json", 1)])
        bad = observation(b'{"apiVersion":"v4","ok":true,"result":{"valid":false}}', 1)
        self.assertTrue(reference_ok(lint, 0, bad))
        bad["stdout"] = bad["stdout"].replace(b"false", b"true")
        self.assertFalse(reference_ok(lint, 0, bad))
        cases = {c.name: c for c in slice_cases({"templates": []})}
        zsh = observation(b"#compdef lando\n# lando completion 1 zsh\n")
        self.assertTrue(reference_ok(cases["script/zsh"], 0, zsh))
        stale = cases["cache/stale-source"]
        hit = observation(stale.replies[1])
        self.assertTrue(reference_ok(stale, 1, hit))
        self.assertFalse(reference_ok(stale, 3, hit))

    def test_refusal_cannot_match_and_tab_cannot_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            row = observation(b"lando-completion 1 none\n")
            case = Case("cursor/test", [("__internal:complete 1 bash 1 lando a", 0)])
            pair = {"reference": ([row], None), "candidate": ([dict(row, read_only=False)], None)}
            result = compare(case, pair, Path(tmp))
            self.assertEqual(result["changed"], [[0, ["read_only"]]])
            self.assertEqual(result["status"], "mismatch")
            pair["candidate"] = ([observation(b'{"_tag":"NativeUnsupportedError"}', 2)], None)
            self.assertEqual(compare(case, pair, Path(tmp))["status"], "unimplemented")
            pair["reference"] = pair["candidate"]
            self.assertEqual(compare(case, pair, Path(tmp))["status"], "reference-error")

    def test_private_indexes_must_agree_and_describe_new_task(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = root / "synthetic app"
            key = sha256(str(app).encode()).hexdigest()[:12]
            record = {
                "root": str(app),
                "version": "4.0.0-dev+48d4e9187",
                "proof": "a" * 64,
                "observed": "b" * 64,
                "manifest": {"name": "demo", "services": ["db", "web"], "tasks": [{"name": "lintnew"}]},
            }
            for prefix in ("demo", "tooling"):
                path = root / f"home/cache/apps/{prefix}-{key}/commands.v1.json"
                path.parent.mkdir(parents=True)
                path.write_text(json.dumps(record))
                path.chmod(0o600)
            self.assertTrue(valid_indexes(index_files(root, app, "lintnew")))
            self.assertFalse(valid_indexes(index_files(root, app, "lint")))
            path.chmod(0o644)
            self.assertFalse(valid_indexes(index_files(root, app, "lintnew")))
            path.chmod(0o600)
            path.write_text(json.dumps(record) + " ")
            self.assertFalse(valid_indexes(index_files(root, app, "lintnew")))
            path.write_bytes(b"garbage")
            self.assertFalse(valid_indexes(index_files(root, app, "lintnew")))

    def test_corrupt_only_the_selected_private_fixture(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = root / "app"
            key = sha256(str(app).encode()).hexdigest()[:12]
            base = root / f"home/cache/apps/tooling-{key}"
            base.mkdir(parents=True)
            self.assertFalse(corrupt_tooling(root, app, "candidate"))
            native = base / "commands.v1.json"
            legacy = base / "commands.bin"
            native.write_bytes(b"native")
            legacy.write_bytes(b"legacy")
            self.assertTrue(corrupt_tooling(root, app, "candidate"))
            self.assertEqual(native.read_bytes(), b"{}")
            self.assertEqual(legacy.read_bytes(), b"legacy")
            self.assertTrue(corrupt_tooling(root, app, "reference"))
            self.assertEqual(legacy.read_bytes(), b"{}")

    def test_missing_and_modified_notices(self):
        install = {"files": {"licenses/blood/" + k: {"sha256": v} for k, v in NOTICES.items()}}
        self.assertEqual(missing_notices(install), [])
        install["files"]["licenses/blood/LICENSE"]["sha256"] = "modified"
        del install["files"]["licenses/blood/UNICODE-LICENSE.txt"]
        self.assertEqual(missing_notices(install), ["LICENSE", "UNICODE-LICENSE.txt"])
