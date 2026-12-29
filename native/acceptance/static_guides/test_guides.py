import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import guides as g


class StaticGuideTests(unittest.TestCase):
    def test_frozen_pilot(self):
        plan = g.frozen()
        self.assertEqual(len({(c["id"], c["name"]) for c in plan}), 28)
        commands = [
            s["props"]["command"]
            for c in plan
            for s in c["steps"]
            if "command" in s["props"]
        ]
        self.assertEqual((len(commands), len(set(commands))), (75, 31))
        self.assertEqual(
            sum(s["kind"] == "UseFixture" for c in plan for s in c["steps"]), 16
        )

    def test_frozen_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in g.PINS:
                shutil.copyfile(g.HERE / name, root / name)
            for name in g.PINS:
                with self.subTest(name=name):
                    path = root / name
                    raw = path.read_bytes()
                    path.write_bytes(raw + b" ")
                    with self.assertRaisesRegex(ValueError, "Changed"):
                        g.frozen(root)
                    path.write_bytes(raw)

    def test_edited_command_rejected(self):
        plan = g.frozen()
        plan[0]["steps"][0]["props"]["command"] = "lando config set unsafe true"
        with self.assertRaisesRegex(ValueError, "Plan changed"):
            g.evaluate(plan, [])

    def test_missing_scenario_rejected(self):
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            g.evaluate(g.frozen(), [])

    def test_argv_only(self):
        with patch.object(g.subprocess, "Popen") as start:
            proc = start.return_value.__enter__.return_value
            proc.returncode = 0
            proc.communicate.return_value = (b"raw\r\n", b"")
            row = g.invoke(
                Path("binary"),
                {"command": "lando version --json --jq ."},
                Path("."),
                {},
            )
            self.assertEqual(
                start.call_args.args[0],
                [Path("binary"), "version", "--json", "--jq", "."],
            )
            self.assertFalse(start.call_args.kwargs.get("shell"))
            self.assertEqual(row["stdout"], "raw\r\n")

    def test_machine_errors(self):
        for text, tag in [
            ('{"_tag":"result"}', None),
            ('{"errors":[{"code":"First"}]}', "First"),
            ('{}\n{"error":{"_tag":"Wrong"}}', None),
            ('{}\n{"_tag":"result","envelope":{"error":{"_tag":"Final"}}}', "Final"),
        ]:
            self.assertEqual(g.tag({"code": 2, "stdout": text, "stderr": ""}), tag)
        self.assertEqual(
            g.tag({"code": 1, "stdout": "", "stderr": "x\ncode: ErrorTag\n"}),
            "ErrorTag",
        )

    def test_refusal_requires_exact_streams_and_state(self):
        ref = {"code": 0, "stdout": "ok", "stderr": "", "unchanged": True, "state": {}}
        for stdout, stderr in g.REFUSALS:
            candidate = ref | {"code": 2, "stdout": stdout, "stderr": stderr}
            self.assertEqual(g.classify(ref, candidate), "unsupported")
            for change in [
                {"code": 0},
                {"stdout": stdout + " "},
                {"stderr": stderr + " "},
                {"unchanged": False},
                {"state": {"new": []}},
            ]:
                self.assertEqual(g.classify(ref, candidate | change), "different")
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            g.validate_row(ref, {".": None})

    def test_verify_and_tag_are_both_required(self):
        case = g.frozen()[0]
        rows = [
            {
                "code": s["props"].get("expectExit", 0),
                "stdout": "",
                "stderr": "",
                "unchanged": True,
            }
            for s in case["steps"]
            if "command" in s["props"]
        ]
        self.assertEqual(len(g.assertions(case, rows, iter([True] * 7))), 1)
        rows[-2]["stderr"] = "code: CommandInputValidationError"
        self.assertFalse(g.assertions(case, rows, iter([True] * 7)))
        self.assertTrue(g.assertions(case, rows, iter([True] * 6 + [False])))
        with self.assertRaises(ValueError):
            g.assertions(case, rows + rows, iter([True] * 7))

    def test_offline_digest_before_evaluation(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            path.write_text(json.dumps({}))
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                g.replay(path, "0" * 64, g.frozen())

    def test_fixture_required_on_replay(self):
        case = next(c for c in g.frozen() if c["name"] == "inspect-invalid")
        hashes = {"docs/guides/config-views/fixtures/invalid/.lando.yml": "pinned"}
        expected = g.expected_state(case, hashes)
        row = {
            "code": 0,
            "stdout": "",
            "stderr": "",
            "unchanged": True,
            "state": {
                k: [0o40700 if v is None else 0o100600, v] for k, v in expected.items()
            },
        }
        g.validate_row(row, expected)
        row["state"]["app/.lando.yml"][1] = "other"
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            g.validate_row(row, expected)
        del row["state"]["app/.lando.yml"]
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            g.validate_row(row, expected)

    def test_reordered_scenarios(self):
        plan = g.frozen()
        with self.assertRaisesRegex(ValueError, "order drift"):
            g.evaluate(plan, [{"scenario": "wrong"}] * 28)
