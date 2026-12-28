"""Exercise a relocated release binary without Bun, host tools or user state."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import tomllib
import unittest

import yaml

from catalog import ROOT


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cli = self.root / "lando"
        shutil.copy(Path(__file__).parent / "dist/templates", self.cli)

    def invoke(self, *args, cwd=None):
        return subprocess.run([self.cli, *args], cwd=cwd or self.root,
                              env={"PATH": "", "HOME": str(self.root)}, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=5)

    def machine(self, *args, error=None, cwd=None):
        result = self.invoke(*args, "--format=json", cwd=cwd)
        self.assertEqual(result.returncode, int(error is not None), result)
        self.assertEqual(result.stderr, b"")
        wire = json.loads(result.stdout)
        self.assertEqual(wire["apiVersion"], "v4")
        self.assertTrue(wire["command"])
        self.assertEqual(wire["warnings"], [])
        self.assertEqual(wire["deprecations"], [])
        self.assertEqual(wire["ok"], error is None)
        if error:
            self.assertNotIn("result", wire)
            self.assertEqual(wire["error"]["_tag"], error)
            self.assertTrue(wire["error"]["remediation"])
            return wire["error"]
        self.assertNotIn("error", wire)
        return wire["result"]

    def test_catalog(self):
        for group, count in (("templates", 8), ("recipes", 28)):
            rows = self.machine(group)[group]
            self.assertEqual(len(rows), count)
            wire = json.loads(self.invoke(group + ":list", "--format", "json").stdout)
            self.assertEqual(wire["command"], "meta:" + group + ":list")
            self.assertEqual(wire["result"][group], rows)
        self.assertNotIn(b"static-site", self.invoke("templates").stdout)
        for name in ("drupal-module", "hugo"):
            described = self.machine("templates:describe", name)
            self.assertEqual(described, self.machine("create", name, "--describe"))
            self.assertEqual(described["source"], {"kind": "bundled"})
            self.assertEqual(described["template"]["id"], name)
            self.assertEqual(described["approval"]["requirement"], "exempt")

    def test_hugo(self):
        source = ROOT / "templates/hugo"
        notes = [step["message"] for step in yaml.safe_load(
            (source / "template.yml").read_bytes())["steps"] if "message" in step]
        for name in ("my-site", 'My "Hugo" site\x7f'):
            target = self.root / name
            args = ("hugo", name, "--yes")
            preview = self.machine("create", *args, "--dry-run")
            self.assertEqual(preview, self.machine("templates:validate", *args))
            self.assertEqual(preview["status"], "planned")
            self.assertNotIn("started", preview)
            self.assertFalse(target.exists())
            result = self.machine("create", *args)
            self.assertEqual(result["status"], "created")
            self.assertEqual(result["consent"], "exempt")
            self.assertFalse(result["started"])
            self.assertEqual(result["messages"], notes)
            self.assertEqual(result["files"], preview["files"])
            expected = {str(p.relative_to(source / "files")): p.read_bytes()
                        for p in (source / "files").rglob("*") if p.is_file() and p.suffix != ".tmpl"}
            title = json.dumps(name)
            expected["hugo.toml"] = f"baseURL = '/'\nlocale = 'en-us'\ntitle = {title}\n".encode()
            self.assertEqual(len(expected), 7)
            self.assertEqual({str(p.relative_to(target)): p.read_bytes()
                              for p in target.rglob("*") if p.is_file()}, expected)
            self.assertEqual(tomllib.loads((target / "hugo.toml").read_text())["title"], name)
            self.assertEqual(result["files"], [
                dict(path=path, mode="0644", action="render" if path == "hugo.toml" else "copy",
                     existed=False, replaced=False, digest=sha256(data).hexdigest(), byteLength=len(data))
                for path, data in sorted(expected.items())])
            for path in expected:
                self.assertEqual((target / path).stat().st_mode & 0o777, 0o644)

    def test_drupal(self):
        for folder, project, flags in [
            ("Site-News", "site_news", ["--yes"]), ("demo", "sample2", ["--project=sample2"]),
            ("other", "module_x", ["--answer", "project=module_x"]),
            ("more", "custom", ["--answer=project=custom"]),
        ]:
            path = project + ".info.yml"
            plain = self.invoke("create", "drupal-module", folder, *flags)
            self.assertEqual(plain.stdout, f"Applied drupal-module at {self.root / folder}\nrender  {path}\n".encode())
            expected = f"name: '{project}'\ntype: module\ncore_version_requirement: ^11 || ^12\n"
            self.assertEqual((self.root / folder / path).read_bytes(), expected.encode())

    def test_no_fallback_for_governed_sources(self):
        for ref in ("plugin", "mean", "redis", "rails", "mailpit", "node-postgres",
                    "./hugo", "index:static-site", "https://example.invalid/template.git"):
            self.machine("create", ref, "new", "--yes", error="UnsupportedTemplate")
        for flag in ("--add", "--trust", "--approve", "--unknown"):
            self.machine("create", "hugo", "new", flag, error="InvalidCliInvocationError")
        self.machine("create", "drupal-module", "new", "--project=ok", "--project=again",
                     error="InvalidCliInvocationError")
        for value in ("", "1thing", "../new", "A", "wrong-name", "a\n"):
            self.machine("create", "drupal-module", "new", "--project=" + value, error="PromptValidationError")
        self.assertEqual(list(self.root.iterdir()), [self.cli])

    def test_implicit_destination(self):
        preview = self.machine("create", "hugo", "--dry-run")
        self.assertEqual(preview["destination"], str(self.root / "hugo"))
        self.assertEqual(self.machine("create", "hugo", "-y")["files"], preview["files"])
        self.assertEqual(self.machine("templates:validate", "hugo"), preview)
        self.machine("templates:validate", "hugo", "hugo", error="TemplateTargetError")
        self.machine("create", "hugo", "--dry-run", error="TemplateTargetError")

    def test_instance_and_destination_are_distinct(self):
        result = self.machine("templates:validate", "drupal-module", "Site-News", "--name", "news")
        self.assertEqual(result["instance"], "news")
        self.assertEqual(result["answers"], {"project": "site_news"})
        result = self.machine("create", "hugo", "--name=my-site", "--dry-run")
        self.assertEqual(result["destination"], str(self.root / "my-site"))
        self.machine("create", "hugo", "--name=../outside", error="TemplateTargetError")

    def test_project_diagnostics(self):
        args = ["templates:validate", "drupal-module"]
        error = self.machine(*args, "--project=Bad", error="PromptValidationError")
        self.assertEqual(error["promptName"], "project")
        self.assertEqual(error["promptType"], "text")
        self.assertTrue(error["message"].endswith(error["issue"]))
        for reserved in ("con", "nul", "lpt1"):
            error = self.machine(*args, "--project=" + reserved, error="TemplatePolicyError")
            self.assertEqual(error["message"], f"Refused unsafe template path {reserved}.info.yml.")
        self.assertEqual(list(self.root.iterdir()), [self.cli])

    def test_reserved_and_occupied(self):
        existing = self.root / "existing"
        existing.mkdir()
        link = self.root / "link"
        link.symlink_to(existing)
        sentinel = existing / "hugo.toml"
        sentinel.write_bytes(b"preserve")
        (self.root / "empty").mkdir()
        for target in ("existing", "link", "empty", "..", "../outside", ".git", "a/b", "a\\b", "NUL", "a\n"):
            self.machine("create", "hugo", target, error="TemplateTargetError")
        for folder in (".Git", ".lando/scripts"):
            cwd = self.root / folder
            cwd.mkdir(parents=True)
            self.machine("create", "hugo", "new", cwd=cwd, error="TemplateTargetError")
            self.assertEqual(list(cwd.iterdir()), [])
        self.assertEqual(sentinel.read_bytes(), b"preserve")
        self.assertTrue(link.is_symlink())

    def test_concurrent_creates_do_not_replace(self):
        def create(_):
            return self.invoke("create", "hugo", "target", "--format=json")
        with ThreadPoolExecutor(8) as pool:
            results = list(pool.map(create, range(24)))
        self.assertEqual(sum(r.returncode == 0 for r in results), 1)
        for r in results:
            if r.returncode:
                self.assertEqual(json.loads(r.stdout)["error"]["_tag"], "TemplateTargetError")
        self.assertEqual(len(list((self.root / "target").rglob("*"))), 10)
        self.assertFalse(list(self.root.glob(".lando-create-*")))
