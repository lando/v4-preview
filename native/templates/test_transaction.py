"""Test the compiled in-memory probe. No TypeScript CLI or publication service."""
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest

from catalog import DESCRIBE_PINS
from fixture.build import build
from reference_fixture import Fixture
from test_preview import DIGESTS, PREVIEW, WEB, entry, request
from test_reference import snapshot


def state(template, *files):
    root = any(f["path"] == ".lando.yml" for f in files)
    fragment = any(f["path"] == f".lando/{template}.yml" for f in files)
    return dict(anchor="fixture-shop", generation=7, pending=False, projectOwner="project",
                directoryOwner="project" if fragment else "missing",
                rootOwner="project" if root else "missing",
                fragmentOwner="project" if fragment else "missing",
                snapshot=request(template, files=list(files)))


def review(source):
    return dict(action="review", reviewed=source, current=source, decision="", scope="", fault="none")


def compact(obj):
    return json.dumps(obj, separators=(",", ":")).encode()


class TransactionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        cls.addClassCleanup(temp.cleanup)
        cls.model = build(Path(temp.name))

    def setUp(self):
        self.fixture = Fixture()
        self.addCleanup(self.fixture.cleanup)
        self.work = self.fixture.root / "shop"
        self.work.mkdir()
        (self.work / ".lando.yml").write_text("name: unrelated\n")

    def call(self, data, error=None):
        original = snapshot(self.work)
        payload = data if isinstance(data, bytes) else compact(data)
        proc = self.fixture.run(self.model, self.work, [], payload)
        self.assertEqual(snapshot(self.work), original)
        self.assertEqual(proc.returncode, int(bool(error)), proc)
        self.assertEqual(proc.stderr, b"")
        report = json.loads(proc.stdout)
        self.assertIs(report["fixtureOnly"], True)
        self.assertIs(report["applyEnabled"], False)
        if error:
            self.assertEqual(report, dict(fixtureOnly=True, applyEnabled=False, error="Refusal." + error))
        return report

    def approved(self, source):
        probe = review(source)
        result = self.call(probe)
        self.assertEqual(result["status"], "review")
        self.assertRegex(result["scope"], "^[0-9a-f]{64}$")
        preview = self.fixture.run(PREVIEW, self.work, [], compact(source["snapshot"]))
        self.assertEqual(preview.returncode, 0, preview)
        self.assertEqual(result["preview"], json.loads(preview.stdout))
        pin = DESCRIBE_PINS[source["snapshot"]["template"]]
        evidence = ["fixture-only/add/files/v1", pin, compact(source).decode(),
                    preview.stdout.decode().rstrip("\n")]
        self.assertEqual(result["scope"], sha256(compact(evidence)).hexdigest())
        return probe | dict(action="simulate", decision="approve-fixture-files", scope=result["scope"])

    def test_round_trip(self):
        for template, expected in DIGESTS.items():
            for files in [(), (entry(),)]:
                with self.subTest(template=template, root=bool(files)):
                    source = state(template, *files)
                    decision = self.approved(source)
                    committed = self.call(decision)
                    self.assertEqual(committed["status"], "committed")
                    self.assertEqual(committed["staged"], 2)
                    new = committed["state"]
                    self.assertEqual(new["generation"], 8)
                    self.assertEqual(new["anchor"], source["anchor"])
                    for field in ("projectOwner", "directoryOwner", "rootOwner", "fragmentOwner"):
                        self.assertEqual(new[field], "project")
                    published = {f["path"]: f for f in new["snapshot"]["files"]}
                    receipts = committed["receipts"]
                    self.assertEqual([r["path"] for r in receipts], [f".lando/{template}.yml", ".lando.yml"])
                    if files:
                        self.assertEqual(tuple(r["digest"] for r in receipts), expected)
                    for receipt in receipts:
                        path = receipt["path"]
                        mode = "0600" if files and path == ".lando.yml" else "0644"
                        self.assertEqual(published[path], entry(published[path]["content"], path, mode))
                        self.assertEqual(receipt["digest"], published[path]["digest"])
                    self.call(decision | dict(current=new), "Stale")
                    repeated = self.call(self.approved(new))
                    self.assertEqual(repeated["status"], "unchanged")
                    self.assertEqual(repeated["state"], new)
                    self.assertEqual(repeated["receipts"], [])

    def test_discard_stage_and_retry(self):
        for template in DIGESTS:
            initial = state(template, entry())
            pair = self.call(self.approved(initial))["state"]["snapshot"]["files"]
            root, fragment = pair
            self.call(review(state(template, root, fragment) | dict(fragmentOwner="foreign")), "Ownership")
            self.call(review(state(template, root, fragment) | dict(directoryOwner="missing")), "Ownership")
            cases = [(initial, ["after-fragment", "after-root"]),
                     (state(template, root), ["after-fragment"]),
                     (state(template, entry(), fragment), ["after-root"])]
            for source, points in cases:
                decision = self.approved(source)
                for index, point in enumerate(points + ["before-swap"], 1):
                    result = self.call(decision | dict(fault=point))
                    self.assertEqual(result["status"], "rolled-back")
                    self.assertEqual(result["staged"], min(index, len(points)))
                    self.assertEqual(result["state"], source)
                    self.assertEqual(result["receipts"], [])
                self.assertEqual(self.call(decision)["status"], "committed")

    def test_review_binding_and_read_set(self):
        source = state("redis", entry())
        decision = self.approved(source)
        for change in (dict(decision=""), dict(decision="--yes"), dict(scope="0"*64)):
            self.call(decision | change, "Consent")
        for changed in [source | dict(anchor="fixture-other"), source | dict(generation=8),
                        source | dict(directoryOwner="project"), state("redis", entry(mode="0644")),
                        state("redis", entry(WEB.replace("22", "24"))), state("mailpit", entry()),
                        source | dict(snapshot=request("redis", entry(), instance="other"))]:
            self.call(decision | dict(current=changed), "Stale")
            self.call(decision | dict(reviewed=changed, current=changed), "Consent")
        linked = self.call(decision)["state"]["snapshot"]["files"][0]
        repair = self.approved(state("redis", linked))
        drift = state("redis", linked | dict(mode="0644"))
        self.call(decision | dict(current=state("redis", entry("private-unreviewed\n")),
                                  fault="after-root"), "Stale")
        for fault in ("none", "after-fragment"):
            self.call(repair | dict(current=drift, fault=fault), "Stale")

    def test_protocol(self):
        wire = compact(review(state("mailpit")))
        for broken in (b"", b"\xff", wire + b" " * 131072, b'{"action":"review",' + wire[1:]):
            self.call(broken, "Input")

    def test_fail_closed(self):
        source = state("mailpit", entry())
        for field in ("rootOwner", "fragmentOwner", "directoryOwner", "projectOwner"):
            self.call(review(source | {field: "foreign"}), "Ownership")
        self.call(review(source | dict(pending=True)), "Busy")
        self.call(review(source | dict(anchor="../shop")), "Input")
        self.call(review(source | dict(generation=4294967295)), "Input")
        terminal = self.call(self.approved(source | dict(generation=4294967294)))["state"]
        self.assertEqual(terminal["generation"], 4294967295)
        self.assertEqual(self.call(self.approved(terminal))["status"], "unchanged")
        for bad in (state("plugin"), state("redis", entry(path=".lando.ts")),
                    state("redis", entry() | dict(kind="symlink")),
                    state("redis", entry() | dict(digest="0"*64))):
            self.call(review(bad), "InvalidPlan")
        decision = self.approved(source)
        for change in (dict(action="apply"), dict(fault="execute"), dict(writes=[])):
            self.call(decision | change, "Input")
