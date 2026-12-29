"""No reference binary or project access needed to test the snapshot boundary."""
from hashlib import sha256
from itertools import permutations
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_add_reference import PREVIEW, WEB
from test_reference import NATIVE, snapshot

# Captured from compiled reference dry runs at 75f8ba63 with the WEB fixture.
DIGESTS = {
    "redis": ("b28c3392ab681d27594c0d161150a6196aeba5b22273cd0933b4d9d802ae72d6",
              "b4a0d1c40ecd0c42453224921f1636bcfe04e3fc93abd99f85ce3839d9984180"),
    "mailpit": ("9534d4ded39e143c97aea5d35b3fe901f42325cda816141e5934f01c86ad61a4",
                "3e0a88b3fe110c172a94bc9dfff8dbda5ba1cb50c10390c42d10f4a463035109"),
}


def entry(content=WEB, path=".lando.yml", mode="0600"):
    return dict(path=path, kind="file", mode=mode, digest=sha256(content.encode()).hexdigest(),
                content=content)


def request(template="redis", *files, **fields):
    return dict(template=template, project="shop", instance=template, service="", files=files) | fields


class PreviewTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.cwd = Path(temp.name)
        (self.cwd / ".lando.yml").write_text("name: must-be-ignored\n")

    def invoke(self, data, status=0, cli=PREVIEW, args=()):
        before = snapshot(self.cwd)
        if not isinstance(data, bytes):
            data = json.dumps(data, separators=(",", ":")).encode()
        proc = subprocess.run([cli, *args], cwd=self.cwd, env={}, input=data,
                              capture_output=True, timeout=5)
        self.assertEqual(snapshot(self.cwd), before)
        self.assertEqual(proc.returncode, status, proc)
        self.assertEqual(proc.stderr, b"")
        wire = json.loads(proc.stdout)
        if cli == PREVIEW:
            self.assertIs(wire["applyEnabled"], False)
        self.assertIs(wire["ok"], status == 0)
        return wire

    def refuse(self, data, tag="UnsupportedSnapshot"):
        wire = self.invoke(data, 1)
        self.assertTrue(wire["error"].pop("remediation"))
        self.assertEqual(wire, dict(ok=False, applyEnabled=False, error={"_tag": tag}))

    def test_merge_repeat_repair_and_attach(self):
        for name, digests in DIGESTS.items():
            path = f".lando/{name}.yml"
            root = entry()
            wire = self.invoke(request(name, root))
            fragment, merged = wire["writes"]
            self.assertEqual(merged, dict(path=".lando.yml", content=WEB + f"includes:\n  - {path}\n"))
            self.assertEqual(fragment["path"], path)
            receipts = wire["result"]["files"]
            self.assertEqual([receipt["action"] for receipt in receipts], ["render", "merge"])
            self.assertEqual([receipt["mode"] for receipt in receipts], ["0644", "0600"])
            for change, receipt, digest in zip(wire["writes"], receipts, digests, strict=True):
                blob = change["content"].encode()
                self.assertEqual((sha256(blob).hexdigest(), len(blob)), (digest, receipt["byteLength"]))
                self.assertEqual(receipt["digest"], digest)
            self.assertEqual(wire["preconditions"], [
                dict(path=path, kind="missing", mode="", digest=""),
                {k: v for k, v in root.items() if k != "content"},
            ])
            original = entry(**fragment, mode="0644")
            linked = entry(**merged)
            repeat = self.invoke(request(name, linked, original))
            self.assertEqual(repeat["writes"], [])
            self.assertEqual(repeat["result"]["unchanged"], [path, ".lando.yml"])
            self.assertEqual(repeat["preconditions"], [
                {k: v for k, v in item.items() if k != "content"} for item in (original, linked)])
            self.assertEqual(self.invoke(request(name, linked))["writes"], [fragment])
            self.assertEqual(self.invoke(request(name, root, original))["writes"], [merged])
            self.refuse(request(name, root, entry("changed\n", path)), "TemplateConflictError")

    def test_root_field_order(self):
        services = "services:\n  web:\n    type: node:22\n  jobs:\n    type: php:8.4\n"
        fields = ("name: store\n", 'lando: "^4"\n', "primary: jobs\n", services)
        for order in permutations(fields):
            text = "".join(order)
            wire = self.invoke(request("redis", entry(text)))
            self.assertEqual(wire["result"]["answers"], {"service": "jobs"})
            self.assertEqual(wire["result"]["lando"]["app"], "store")
            merged = wire["writes"][1]["content"]
            self.assertEqual(merged, text + "includes:\n  - .lando/redis.yml\n")
            self.assertEqual(self.invoke(request("redis", entry(merged)))["writes"], wire["writes"][:1])
        for duplicate in (*fields[:3], "services:\n  other:\n    type: php\n"):
            self.refuse(request("redis", entry("".join(fields) + duplicate)))
        self.refuse(request("redis", entry(services + "primary: web\n")))
        self.refuse(request("redis", entry(services + "name: shop\nprimary: missing\n")))

    def test_missing(self):
        for name in DIGESTS:
            wire = self.invoke(request(name))
            root = wire["writes"][1]
            self.assertEqual(root["content"], f'name: shop\nlando: "^4"\nincludes:\n  - .lando/{name}.yml\n')
            self.assertEqual([c["kind"] for c in wire["preconditions"]], ["missing", "missing"])

    def test_updated_root_must_fit(self):
        prefix = "name: shop\nservices:\n  web:\n    type: php:"
        addition = "includes:\n  - .lando/redis.yml\n"
        limit = 16384 - len(prefix + "\n" + addition)
        root = prefix + "1" * limit + "\n"
        plan = self.invoke(request("redis", entry(root)))
        self.assertEqual(plan["writes"][1]["content"], root + addition)
        files = [entry(**change) for change in plan["writes"]]
        self.assertEqual(self.invoke(request("redis", *files))["writes"], [])
        self.refuse(request("redis", entry(prefix + "1" * (limit + 1) + "\n")))

    def test_envelope(self):
        wire = json.dumps(request(), separators=(",", ":")).encode()
        for bad in (b"", b"\xff", b"{", b'{"apply":true,' + wire[1:], b'{"project":"shop",' + wire[1:],
                    wire + b" " * 65536, wire + wire):
            self.refuse(bad)
        self.refuse(request("plugin"))
        self.refuse(request("mailpit", service="web"))

    def test_paths(self):
        for name in DIGESTS:
            for stem in ("con", "nul", "aux", "prn", "com0", "lpt9"):
                self.refuse(request(name, instance=stem), "TemplateManifestError")
            for stem in ("", "a/b", "../etc", "a\\b", "x:", "x.", "a b", "A", "true", "a"*64):
                self.refuse(request(name, instance=stem))
                self.refuse(request(name, project=stem))
        for path in (".lando.ts", ".lando.yaml", ".lando.local.yml", ".lando/other.yml",
                     ".lando/../redis.yml", ".lando/scripts/run", "/etc", "README"):
            self.refuse(request("redis", entry(path=path)))

    def test_evidence(self):
        self.refuse(request("redis", entry(), entry()))
        for kind in ("symlink", "directory", "missing", "hardlink"):
            self.refuse(request("redis", entry() | dict(kind=kind)))
        for mode in ("0777", "0755", "", "644"):
            self.refuse(request("redis", entry(mode=mode)))
        self.refuse(request("redis", entry() | dict(content="name: other\n")), "SnapshotDigestMismatch")

    def test_unsupported_landofiles(self):
        for text in ("", WEB.rstrip(), WEB.replace("\n", "\r\n"), "name: global\n", "name: scratch-a\n",
                     WEB + "includes:\n  - .lando/other.yml\n", WEB + "recipe: mean\n",
                     WEB + "    environment:\n      TOKEN: sensitive\n",
                     WEB + "    depends_on:\n      - db\n  db:\n    type: mysql\n    depends_on:\n      - web\n"):
            self.refuse(request("redis", entry(text)))

    def test_refused_layouts(self):
        for name in DIGESTS:
            include = f"includes:\n  - .lando/{name}.yml\n"
            for text in (
                "name: &project shop\n", "name: !override shop\n", "name: *unknown\n",
                "name: shop\n---\nname: shop\n", "name: shop\n\n",
                WEB.replace("  web:", "   web:"), WEB.replace("node:22", "'node:22'"),
                WEB + '    environment: {LOG_LEVEL: debug}\n',
                WEB + "    depends_on: [db]\n  db:\n    type: mysql\n",
                WEB + include.replace("  - ", "    - "),
                "name: 'shop'\n", "name: shop # note\n", "name: e-12\n",
                "name: on\n", "name: café\n", "name: shop\nlando: ^4\n",
                "services: {}\nname: shop\n", "name: shop\nservices:\n\tweb:\n    type: node\n",
                WEB.replace("web:", "false:"), WEB.replace("node:22", "node:22.x"),
                WEB.replace("node:22", "node:22.1.2.3"), WEB + "    type: node:24\n",
                WEB + "    mailFrom: false\n", WEB + "    environment:\n      LOG_LEVEL: info\n",
                WEB + "    environment:\n      CACHE_URL: redis://cache:6380\n",
                WEB + "    depends_on:\n      - web\n", WEB + "    depends_on:\n      - absent\n",
                WEB + include + "primary: web\n", WEB + include + include,
                WEB + include.replace(".lando/", "./.lando/"),
            ):
                with self.subTest(template=name, text=text):
                    self.refuse(request(name, entry(text)))

    def test_service_limit(self):
        for size in (63, 64):
            name = "a" * size
            sample = request("redis", entry(WEB.replace("web:", name + ":")))
            if size == 63:
                self.assertEqual(self.invoke(sample)["result"]["answers"], {"service": name})
            else:
                self.refuse(sample)

        root = "name: shop\nservices:\n" + "".join(f"  api{i}:\n    type: node\n" for i in range(32))
        plan = self.invoke(request("redis", entry(root)))
        self.assertEqual(plan["result"]["answers"], {"service": "api0"})
        self.refuse(request("redis", entry(root + "  extra:\n    type: php\n")))

    def test_collisions(self):
        for name in DIGESTS:
            self.refuse(request(name, entry(), instance="web"), "TemplateRequirementError")
        self.refuse(request("redis", entry(), service="worker"), "PromptValidationError")
        taken = WEB + "    environment:\n      REDIS_URL: redis://cache:6379\n"
        self.refuse(request("redis", entry(taken)), "TemplateRequirementError")

    def test_description_never_grants_create(self):
        for name in ("redis", "mailpit", "plugin"):
            self.invoke(b"", 0, NATIVE, ("templates:describe", name, "--format=json"))
            for flag in ("--add", "new-folder"):
                self.invoke(b"", 1, NATIVE, ("create", name, flag, "--yes", "--format=json"))


if __name__ == "__main__":
    unittest.main()
