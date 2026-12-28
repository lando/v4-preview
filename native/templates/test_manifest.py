"""Compiled pure manifest checks. No SDK engine, JS or package installation."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from reference_fixture import Fixture

SOURCE = Path(__file__).resolve().parent / "fixture/manifest"

# Captured from compiled 75f8ba63 create plugin plugin --dry-run.
PLAIN = ("2fd3502cd66de586016ebb3d50c502880c407870f73b1d95adf9ffafc132355d", 298)
VECTORS = {
    "bare": PLAIN, "tooling-engine": PLAIN, "route-filter": PLAIN,
    "config-translator": PLAIN, "recipe": PLAIN,
    "service-type": ("d426aa4f72170901cb2690402b570b8571f67eba46c5c494efea83392df85e19", 346),
    "provider": ("c6427c7a57650f1c7f5dfe3d0bbe25155782d017a798b919680e5bf72a910fc7", 343),
    "template-engine": ("21abdbe997f9f817743f437b2ebfd0f190cc96c2adc997736d52c8655f23b7b3", 349),
}


def wire(value):
    return json.dumps(value, separators=(",", ":")).encode()


def canonical_answers(variant, **extra):
    answers = dict(package="@acme/lando-plugin-parity", variant=variant, cspace="acme", description="Parity")
    answers.update(extra)
    return answers


def sample(variant, **extra):
    answers = canonical_answers(variant, **extra)
    ns = answers["cspace"]
    kind = {"service-type": "serviceTypes", "provider": "providers",
            "template-engine": "templateEngines"}.get(variant)
    contribution = f"contributes:\n  {kind}:\n    - {ns}-example\n" if kind else ""
    content = f'''name: "{answers["package"]}"
version: 0.1.0
api: 4
description: "{answers["description"]}"
entry: ./src/index.ts
requires:
  "@lando/core": ^4.0.0
{contribution}
# Example only. Declare commands in package.json under landoPlugin.contributes.commands.
# - id: "{ns}:reset"
#   summary: Reset saved data.
#   destructive: true
'''
    return bind(answers, content)


def bind(answers, content):
    data = content.encode()
    plan = dict(answersDigest=sha256(wire(answers)).hexdigest(),
                digest=sha256(data).hexdigest(), byteLength=len(data))
    row = dict(api=1, manifestDigest="8ec2523506c8f1bf7ac26e35dd57874191d1e7e2ee61fd03be4daa0a12a5a9a0",
               scriptDigest="62772c9621a3db3bc820ce628450ab5d46e5b7dc8ebcf238866b07883467fad8",
               answersDigest=plan["answersDigest"], path="plugin.yaml", content=content,
               byteLength=len(data), digest=plan["digest"])
    return dict(answers=wire(answers).decode(), plan=plan, proposal=line(row))


def line(row):
    return wire(row).decode() + "\n"


def altered(case, **fields):
    return case | dict(proposal=line(json.loads(case["proposal"]) | fields))


def reference_cases():
    cases = [(dict(variant=variant), pin) for variant, pin in VECTORS.items()]
    cases.extend([
        (dict(variant="provider", package="demo_one.v2", cspace="app2", description="Sample service for a team"),
         ("c83b68e0f58ccb1b305d348c9d913c0ab0ab0b681784659491966a70903b105d", 348)),
        (dict(variant="template-engine", package="@org2/demo-kit", cspace="site-d3", description="Team's toolkit: v2"),
         ("f0e69ca8880ea7daa8b51a7fd72dec669eff9b78144f13051d809ccf61a10797", 356)),
        (dict(variant="bare", package="a"*96, cspace="z"*32, description="x"*256),
         ("d098fe0027e97520dd2f1163ac1f616de94aed868d862a9363d55bb04d427d5c", 647)),
    ])
    return cases


def build_validator(root, pins=None):
    for package, source in (("manifest", "validate"), ("probe", "probe")):
        target = root / package
        target.mkdir()
        path = SOURCE / f"{source}.blood"
        if path.is_symlink():
            raise RuntimeError("Unexpected validator symlink")
        data = path.read_bytes()
        if pins is not None and sha256(data).hexdigest() != pins[path.name]:
            raise RuntimeError("Review the validator changes before updating pins")
        (target / path.name).write_bytes(data)
    (root / "manifest/package.blood").write_text('Package { name: "manifest", caps: [] }\n')
    (root / "probe/package.blood").write_text(
        'Package { name: "probe", entry: "probe.main", caps: [.Stdio], '
        'deps: [Dep { name: "manifest", caps: [] }] }\n')
    (root / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["manifest", "probe"] }\n')
    subprocess.run(["blood", "--frozen", "build", "probe.main", "--release", "-o", "verify"],
                   cwd=root, timeout=120, check=True)
    return root / "verify"


class ManifestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        cls.addClassCleanup(temp.cleanup)
        root = Path(temp.name)
        cls.binary = build_validator(root)

    def setUp(self):
        self.fixture = Fixture()
        self.addCleanup(self.fixture.cleanup)
        self.work = self.fixture.root / "work"
        self.work.mkdir()

    def invoke(self, request, error=None):
        payload = request if isinstance(request, bytes) else wire(request)
        proc = self.fixture.run(self.binary, self.work, [], payload)
        self.assertEqual(list(self.work.iterdir()), [])
        self.assertEqual(proc.returncode, int(bool(error)), proc)
        self.assertEqual(proc.stderr, b"")
        report = json.loads(proc.stdout)
        self.assertIs(report["fixtureOnly"], True)
        self.assertIs(report["applyEnabled"], False)
        if error:
            self.assertEqual(report, dict(fixtureOnly=True, applyEnabled=False, error="Invalid." + error))
        else:
            return report["receipt"]

    def test_reference_receipts(self):
        for fields, (digest, size) in reference_cases():
            request = sample(**fields)
            # Replace the generated expectation with the separately captured plan.
            request["plan"].update(digest=digest, byteLength=size)
            expected = dict(path="plugin.yaml", action="render", mode="0644", replaced=False,
                            existed=False, digest=digest, byteLength=size)
            for suffix in ("", "\n"):
                with self.subTest(answers=request["answers"], suffix=suffix):
                    self.assertEqual(self.invoke(request | dict(answers=request["answers"] + suffix)), expected)

    def test_all_cross_variant_replays(self):
        for source in VECTORS:
            for target in VECTORS:
                if source == target:
                    continue
                with self.subTest(source=source, target=target):
                    old, new = sample(source), sample(target)
                    self.invoke(new | dict(proposal=old["proposal"]), "Binding")
                    # Rebinding the answers and proposal cannot override the retained plan.
                    self.invoke(new | dict(plan=old["plan"]), "Binding")

    def test_identity_and_plan(self):
        case = sample("provider")
        for change in (dict(manifestDigest="a"*64), dict(scriptDigest="a"*64),
                       dict(path="../plugin.yaml"), dict(api=2)):
            self.invoke(altered(case, **change), "Identity")
        for change in (dict(api=True), dict(extra=True), dict(content=None), dict(byteLength=True)):
            self.invoke(altered(case, **change), "Input")
        self.invoke(altered(case, answersDigest="0"*64), "Binding")
        for change in (dict(package="alt"), dict(description="new"), dict(cspace="other")):
            self.invoke(case | dict(answers=sample("provider", **change)["answers"]), "Binding")
        for change in (dict(byteLength=1), dict(digest="a"*64)):
            self.invoke(altered(case, **change), "Bytes")
            self.invoke(case | dict(plan=case["plan"] | change), "Bytes")

    def test_wrong_bytes_and_rebound_data(self):
        case = sample("provider")
        answers = json.loads(case["answers"])
        content = json.loads(case["proposal"])["content"]
        for malformed in (content.rstrip(), content + "\n", content.replace("\n", "\r\n")):
            self.invoke(bind(answers, malformed), "Bytes")
        for text in (content.replace("acme-example", "other"), content + "extra: true\n",
                     content.replace("./src/index.ts", "./other"), json.loads(sample("bare")["proposal"])["content"]):
            forged = bind(answers, text)
            self.invoke(forged | dict(plan=case["plan"]), "Bytes")
            self.invoke(forged, "Manifest")

    def test_reject_unsafe_and_noncanonical(self):
        case = sample("bare")
        for field, values in {
            "package": ("", "Upper", "../demo", "a..b", "-a", "a/b", "@a/.b", "@_a/b", "@a/b/c", "a"*97),
            "cspace": ("", "A", "1a", "a.b", "a_b", "a"*33),
            "description": ("", "   ", "a\nb", 'a"b', "a\\b", "a"*257),
        }.items():
            for value in values:
                self.invoke(sample("bare", **{field: value}), "Answers")
        self.invoke(sample("external"), "Variant")
        for field in ("answers", "proposal"):
            raw = case[field].rstrip("\n")
            endings = ("\n\n", "\r\n", "\x00") if field == "answers" else ("", "\n\n", "\r\n", "\x00")
            for suffix in endings:
                self.invoke(case | {field: raw + suffix}, "Input")
            changed = dict(reversed(json.loads(raw).items()))
            self.invoke(case | {field: line(changed)}, "Input")
            self.invoke(case | {field: raw[:-1] + "," + raw[1:] + "\n"}, "Input")
        for data in (wire(case | dict(path="elsewhere")), b'{"answers":{},' + wire(case)[1:],
                     b"\xff", b" " * 8193, json.dumps(case).encode()):
            self.invoke(data, "Input")
