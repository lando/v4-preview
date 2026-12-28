import tempfile
import unittest
from hashlib import sha256
from pathlib import Path

from cases import GUIDES, Case
from lint_hosts import COMMAND, REFUSAL, observe, probes, verdict

VALID = b'{"apiVersion":"v4","command":"app:config:lint","ok":true,"result":{"valid":true,"violations":[]}}\n'
INVALID = b'{"apiVersion":"v4","command":"app:config:lint","ok":false,"error":{"_tag":"ConfigError","message":"Invalid LANDO_ROUTER_HTTP_PORT"}}\n'


class LintHostTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.streams = Path(temp.name)

    def row(self, code, body, stderr=b"", readonly=True):
        row = {"code": code, "read_only": readonly}
        for key, data in (("stdout", body), ("stderr", stderr)):
            row[key] = sha256(data).hexdigest()
            (self.streams / row[key]).write_bytes(data)
        return row

    def test_matrix_is_separate(self):
        guides = [Case("lint/" + name, [(" ".join(COMMAND), 0)]) for name in GUIDES]
        rows = list(probes(guides))
        self.assertEqual(len({row[0] for row in rows}), 39)
        rows = [r for r in rows if r[-1] is None]
        self.assertEqual(len(rows), 27)
        self.assertEqual(sum(row[3] == ("TERM",) for row in rows), 8)
        self.assertEqual(sum(len(row[4]) == 1 for row in rows), 5)

    def test_exact_bytes_and_state(self):
        ref = self.row(0, VALID)
        for probe, status in [
            (ref, "match"),
            (self.row("timeout", VALID), "timeout"),
            (self.row(0, VALID.rstrip()), "mismatch"),
            (self.row(2, REFUSAL), "safe-refusal"),
            (self.row(2, REFUSAL, b"extra"), "mismatch"),
            (self.row(2, REFUSAL + b"extra"), "mismatch"),
            (self.row(2, REFUSAL, readonly=False), "mutation"),
            (self.row(0, VALID, readonly=False), "mutation"),
        ]:
            with self.subTest(status=status):
                self.assertEqual(verdict(ref, probe, 0, None, self.streams), status)

    def test_invalid_environment_cannot_report_valid(self):
        policy = "bad-port"
        ref = self.row(1, INVALID)
        self.assertEqual(verdict(ref, ref, 1, policy, self.streams), "match")
        self.assertEqual(verdict(ref, self.row(0, VALID), 1, policy, self.streams), "mismatch")
        self.assertEqual(verdict(ref, self.row(2, REFUSAL), 1, policy, self.streams), "safe-refusal")
        self.assertEqual(verdict(ref, ref, 1, "other", self.streams), "reference-error")
        self.assertEqual(verdict(ref, ref, 1, None, self.streams), "reference-error")

    def test_disabled_plugin_requires_a_service_violation(self):
        body = b'{"apiVersion":"v4","command":"app:config:lint","ok":true,"result":{"valid":false,"violations":[{"rule":"landofile.service"}]}}'
        ref = self.row(1, body)
        self.assertEqual(verdict(ref, ref, 1, "disabled-node", self.streams), "match")
        other = self.row(1, body.replace(b"landofile.service", b"other"))
        self.assertEqual(verdict(other, other, 1, "disabled-node", self.streams), "reference-error")

    def test_missing_entry_never_matches(self):
        row = observe(self.streams / "missing", self.streams / "root", {}, (), (), None, self.streams)
        self.assertEqual(verdict(row, row, 0, None, self.streams), "reference-error")
        self.assertEqual(verdict(self.row(0, VALID), row, 0, None, self.streams), "launch-error")
