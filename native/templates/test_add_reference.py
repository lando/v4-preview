"""Optional differential checks for the read-only bundled add planner."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_reference import NATIVE, REFERENCE, snapshot

PREVIEW = NATIVE.with_name("preview")
WEB = "name: shop\nservices:\n  web:\n    type: node:22\n"
PRIMARY = """name: shop
primary: api
services:
  web:
    type: node:22
  api:
    type: node:22
    environment:
      REDIS_URL: redis://cache:6379
"""


@unittest.skipUnless(REFERENCE, "Set LANDO_TEMPLATE_REFERENCE to run the differential suite")
class AddReferenceTests(unittest.TestCase):
    def setUp(self):
        if not Path(REFERENCE).is_absolute() or any(Path(REFERENCE).samefile(p) for p in (NATIVE, PREVIEW)):
            raise ValueError("Use an independent absolute LANDO_TEMPLATE_REFERENCE executable")
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / "shop"
        self.project.mkdir()

    def invoke(self, binary, *args, request=None, status=0):
        with tempfile.TemporaryDirectory(dir=self.root) as home:
            env = {
                "HOME": home, "TMPDIR": home, "PATH": os.defpath,
                "LANDO_USER_CONF_ROOT": home + "/conf",
                "LANDO_USER_CACHE_ROOT": home + "/cache",
                "LANDO_USER_DATA_ROOT": home + "/data",
                "LANDO_SYSTEM_PLUGIN_ROOT": home + "/plugins",
                "LANDO_PROVIDER": "disabled", "LANDO_TELEMETRY": "0",
            }
            before = snapshot(self.project)
            payload = b"" if request is None else json.dumps(request, separators=(",", ":")).encode()
            proc = subprocess.run([binary, *args], cwd=self.project, env=env, input=payload,
                                  capture_output=True, timeout=45)
            self.assertEqual(snapshot(self.project), before)
            self.assertEqual(proc.returncode, status, proc)
            self.assertEqual(proc.stderr, b"")
            return json.loads(proc.stdout)

    def test_describe(self):
        for template in ("redis", "mailpit", "plugin"):
            with self.subTest(template=template):
                args = ("templates:describe", template, "--format=json")
                expected = self.invoke(REFERENCE, *args)
                self.assertIs(expected["ok"], True)
                self.assertEqual(json.dumps(self.invoke(NATIVE, *args), sort_keys=True),
                                 json.dumps(expected, sort_keys=True))

    def compare(self, template, files, instance="", service="", mode="0644"):
        args = ["create", template, "--add", "--dry-run", "--format=json"]
        if instance:
            args.extend(["--name", instance])
        if service:
            args.extend(["--service", service])
        inputs = []
        for name, content in files.items():
            path = self.project / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(content.encode())
            path.chmod(int(mode, 8))
            inputs.append(dict(path=name, kind="file", mode=mode,
                               digest=sha256(content.encode()).hexdigest(), content=content))

        wire = self.invoke(REFERENCE, *args)
        self.assertIs(wire["ok"], True)
        expected = wire["result"]
        self.assertEqual(expected["status"], "planned")
        for key in ("project", "destination"):
            self.assertEqual(expected[key], str(self.project))
            expected[key] = self.project.name

        # Only these synthetic roots have append-only changes. Verify the reconstruction
        # against the reference before using it as a fixture for repeat and repair.
        writes = []
        for change in expected["files"]:
            name = change["path"]
            self.assertIn(name, (".lando.yml", f".lando/{instance or template}.yml"))
            text = files.get(name, "") + "\n".join(change["added"]) + "\n"
            self.assertEqual(len(text.encode()), change["byteLength"])
            self.assertEqual(sha256(text.encode()).hexdigest(), change["digest"])
            writes.append(dict(path=name, content=text))
        request = dict(template=template, project=self.project.name,
                       instance=instance or template, service=service, files=inputs)
        actual = self.invoke(PREVIEW, request=request)
        self.assertIs(actual["ok"], True)
        self.assertIs(actual["applyEnabled"], False)
        self.assertEqual(json.dumps(actual["result"], sort_keys=True), json.dumps(expected, sort_keys=True))
        self.assertEqual(actual["writes"], writes)
        return {item["path"]: item["content"] for item in writes}

    def test_missing_landofile(self):
        for template in ("redis", "mailpit"):
            with self.subTest(template=template):
                self.compare(template, {})

    def test_reserved_and_colliding_names(self):
        path = self.project / ".lando.yml"
        path.write_bytes(WEB.encode())
        path.chmod(0o644)
        root = dict(path=path.name, kind="file", mode="0644", digest=sha256(WEB.encode()).hexdigest(),
                    content=WEB)
        for template in ("redis", "mailpit"):
            for instance in ("con", "web"):
                with self.subTest(template=template, instance=instance):
                    expected = self.invoke(REFERENCE, "create", template, "--add", "--dry-run",
                                           "--format=json", "--name", instance, status=1)
                    request = dict(template=template, project="shop", instance=instance, service="", files=[root])
                    actual = self.invoke(PREVIEW, request=request, status=1)
                    self.assertEqual(actual["error"]["_tag"], expected["error"]["_tag"])

    def test_choices(self):
        for case in (
            ("redis", PRIMARY, "job-queue", ""),
            ("redis", PRIMARY, "sessions", "web"),
            ("redis", "name: shop\n", "", ""),
            ("mailpit", WEB + "  mailpit:\n    type: mailpit\n", "inbox", ""),
            ("mailpit", WEB + "  mailpit:\n    type: mailpit\n    mailFrom: false\n", "inbox", ""),
        ):
            template, root, instance, service = case
            with self.subTest(case=case):
                self.compare(template, {".lando.yml": root}, instance, service)

    def repeat_and_repair(self, template):
        planned = self.compare(template, {".lando.yml": WEB})
        fragment = f".lando/{template}.yml"
        self.assertEqual(set(planned), {".lando.yml", fragment})
        repair = self.compare(template, {".lando.yml": planned[".lando.yml"]})
        self.assertEqual(repair, {fragment: planned[fragment]})
        attach = self.compare(template, {".lando.yml": WEB, fragment: planned[fragment]}, mode="0600")
        self.assertEqual(attach, {".lando.yml": planned[".lando.yml"]})
        self.assertEqual(self.compare(template, {".lando.yml": planned[".lando.yml"],
                                                 fragment: planned[fragment]}), {})

    def test_redis_repeat_and_repair(self):
        self.repeat_and_repair("redis")

    def test_mailpit_repeat_and_repair(self):
        self.repeat_and_repair("mailpit")


if __name__ == "__main__":
    unittest.main()
