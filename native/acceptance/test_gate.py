import subprocess
import tempfile
import unittest
from pathlib import Path

from cases import Case
from gate import (
    HERE,
    benchmark,
    compare,
    evaluate,
    execute,
    manifest,
    percentiles,
    staged_assets,
)


class GateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name).resolve()

    def test_asset_scope(self):
        install = self.work
        (install / "bin").mkdir()
        exe = install / "bin/lando"
        exe.write_bytes(b"binary")
        exe.chmod(0o700)
        (install / ".license").write_bytes(b"notice")
        (install / "share").mkdir()
        (install / "share/catalog").write_bytes(b"data")
        self.assertEqual(manifest(exe, install)["bytes"], 16)
        (install / "link").symlink_to(exe)
        with self.assertRaises(ValueError):
            manifest(exe, install)

    def test_nested_stages_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "disjoint"):
            staged_assets({"reference": self.work, "candidate": self.work / "dist"}, {})

    def test_real_process_and_state(self):
        subprocess.run(["cc", HERE / "measure.c", "-o", self.work / "measure"], check=True)
        exe = self.work / "fixture-cli"
        exe.write_text("""#!/bin/sh
test "$HOME/data" = "$LANDO_USER_DATA_ROOT" || exit 7
if [ "$1" = write ]; then
  test ! -e local || exit 3
  printf 'hello\\n' >local
  printf 'changed\\n'
else
  cat local >&2
  exit 2
fi
""")
        exe.chmod(0o700)
        case = Case("flow", [("write", 0), ("read", 2)])
        pair = {side: execute(case, exe, self.work) for side in ("reference", "candidate")}
        self.assertEqual(compare(case, pair, self.work)["status"], "pass")
        steps = pair["candidate"][0]
        self.assertEqual(steps[1]["stderr"], b"hello\n")
        self.assertIn("local", steps[0]["tree"])
        for key, value in [("stdout", b"changed"), ("stderr", b"x"), ("code", 1), ("tree", {})]:
            with self.subTest(key=key):
                original = steps[0][key]
                steps[0][key] = value
                row = compare(case, pair, self.work)
                self.assertEqual(row["status"], "mismatch")
                self.assertEqual(row["changed"], [[0, [key]]])
                self.assertEqual(set(benchmark([row])), {"reference"})
                steps[0][key] = original
        pair["reference"][0][0]["code"] = 1
        self.assertEqual(compare(case, pair, self.work)["status"], "reference-error")

    def test_no_release_credit_for_subsets(self):
        report = {
            "counts": {"pass": 1, "unselected": 2},
            "benchmarks": {"a": {"reference": {"ns": {"p50": 10, "p95": 15}}}},
            "installs": {"candidate": {"bytes": 1}, "reference": {"bytes": 2}},
            "platforms": {"linux-x64": "exercised", "linux-arm64": "missing"},
            "unverified": {"guide_scenarios": 1607},
        }
        checks = evaluate(report, 20)
        self.assertTrue(checks["selected_contracts"])
        self.assertFalse(checks["full_local_matrix"])
        self.assertFalse(checks["selected_latency_reduced"])
        self.assertFalse(checks["platform_coverage"])
        report["benchmarks"]["a"]["candidate"] = {"ns": {"p50": 9, "p95": 15}}
        self.assertFalse(evaluate(report, 20)["selected_latency_reduced"])
        report["benchmarks"]["a"]["candidate"]["ns"]["p95"] = 14
        self.assertTrue(evaluate(report, 20)["selected_latency_reduced"])
        self.assertFalse(evaluate(report, 19)["selected_latency_reduced"])
        self.assertEqual(percentiles(range(20, 0, -1)), {"p50": 10, "p95": 19})
