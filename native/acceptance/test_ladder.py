import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))

import ladder_lib  # noqa: E402


class NormalizerTests(unittest.TestCase):
    def setUp(self):
        self.roots = [
            ("/home/user/project/app", "<APP_ROOT>"),
            ("/home/user", "<HOME>"),
            ("/tmp/corpus", "<CORPUS>"),
        ]
        self.sample = {
            "plan": {
                "root": "/home/user/project/app",
                "identity": {
                    "appRoot": "/home/user/project/app",
                    "dataRoot": "/home/user/.local/share/lando",
                    "ownerKey": "a" * 64,
                    "contentDigest": "sha256:" + "b" * 64,
                },
                "services": {
                    "web": {
                        "metadata": {"resolvedAt": "2026-12-30T08:39:34.568Z", "source": "/home/user/project/app/.lando.yml"},
                        "provenance": {"files": [{"path": "package.json", "sha256": "c" * 64}]},
                        "mounts": [{"sourceIdentity": "d" * 64, "source": "/tmp/corpus/app/certs/x.pem"}],
                    }
                },
            },
            "events": [{"timestamp": "2026-12-30T08:39:34Z", "id": "123e4567-e89b-12d3-a456-426614174000"}],
        }

    def test_replaces_only_host_roots_timestamps_and_cert_digests(self):
        got = ladder_lib.normalize(self.sample, self.roots)
        self.assertEqual(got["plan"]["root"], "<APP_ROOT>")
        self.assertEqual(got["plan"]["identity"]["appRoot"], "<APP_ROOT>")
        self.assertEqual(got["plan"]["identity"]["dataRoot"], "<HOME>/.local/share/lando")
        self.assertEqual(got["plan"]["services"]["web"]["metadata"]["resolvedAt"], "<TIMESTAMP>")
        self.assertEqual(got["events"][0]["timestamp"], "<TIMESTAMP>")
        self.assertEqual(got["plan"]["services"]["web"]["mounts"][0]["sourceIdentity"], "<CERTIFICATE_DIGEST>")
        # Everything else is preserved.
        self.assertEqual(got["plan"]["identity"]["ownerKey"], "a" * 64)
        self.assertEqual(got["plan"]["identity"]["contentDigest"], "sha256:" + "b" * 64)
        self.assertEqual(got["plan"]["services"]["web"]["provenance"]["files"][0]["sha256"], "c" * 64)
        self.assertEqual(got["events"][0]["id"], "123e4567-e89b-12d3-a456-426614174000")
        self.assertEqual(got["plan"]["services"]["web"]["metadata"]["source"], "<APP_ROOT>/.lando.yml")
        self.assertEqual(got["plan"]["services"]["web"]["mounts"][0]["source"], "<CORPUS>/app/certs/x.pem")

    def test_each_hidden_class_changes_only_when_documented(self):
        base = ladder_lib.canonical(ladder_lib.normalize(self.sample, self.roots))
        # Host root, timestamp and certificate digest variations normalize equally.
        other = json.loads(json.dumps(self.sample))
        other["plan"]["root"] = "/home/user/project/app"
        other["plan"]["services"]["web"]["metadata"]["resolvedAt"] = "2027-01-01T00:00:00.000Z"
        other["plan"]["services"]["web"]["mounts"][0]["sourceIdentity"] = "e" * 64
        self.assertEqual(base, ladder_lib.canonical(ladder_lib.normalize(other, self.roots)))
        # Unrelated values never normalize away.
        changed = json.loads(json.dumps(self.sample))
        changed["plan"]["identity"]["ownerKey"] = "f" * 64
        self.assertNotEqual(base, ladder_lib.canonical(ladder_lib.normalize(changed, self.roots)))
        changed = json.loads(json.dumps(self.sample))
        changed["plan"]["services"]["web"]["provenance"]["files"][0]["sha256"] = "1" * 64
        self.assertNotEqual(base, ladder_lib.canonical(ladder_lib.normalize(changed, self.roots)))
        changed = json.loads(json.dumps(self.sample))
        changed["events"][0]["id"] = "123e4567-e89b-12d3-a456-426614174001"
        self.assertNotEqual(base, ladder_lib.canonical(ladder_lib.normalize(changed, self.roots)))
        # ISO-like user data in a non-timestamp field is preserved.
        changed = json.loads(json.dumps(self.sample))
        changed["plan"]["services"]["web"]["image"] = "2026-12-30T08:39:34Z"
        norm = ladder_lib.normalize(changed, self.roots)
        self.assertEqual(norm["plan"]["services"]["web"]["image"], "2026-12-30T08:39:34Z")
        self.assertNotEqual(base, ladder_lib.canonical(norm))
        # A digest in a non-certificate field is preserved.
        changed = json.loads(json.dumps(self.sample))
        changed["plan"]["services"]["web"]["digest"] = "d" * 64
        norm = ladder_lib.normalize(changed, self.roots)
        self.assertEqual(norm["plan"]["services"]["web"]["digest"], "d" * 64)
        self.assertNotEqual(base, ladder_lib.canonical(norm))

    def test_unconfigured_absolute_path_is_preserved(self):
        changed = json.loads(json.dumps(self.sample))
        changed["plan"]["root"] = "/some/other/place"
        self.assertNotEqual(
            ladder_lib.canonical(ladder_lib.normalize(self.sample, self.roots)),
            ladder_lib.canonical(ladder_lib.normalize(changed, self.roots)),
        )

    def test_compare_returns_differences(self):
        left = {"a": 1, "b": {"c": [1, 2]}}
        right = {"a": 1, "b": {"c": [1, 3]}}
        row = ladder_lib.compare(left, right)
        self.assertEqual(row["status"], "different")
        self.assertEqual(row["differences"][0]["path"], "b.c[1]")
        self.assertEqual(ladder_lib.compare(left, left)["status"], "equal")

    def test_epoch_milliseconds_timestamp(self):
        value = {"metadata": {"resolvedAt": {"epochMilliseconds": 1798620372642}}}
        got = ladder_lib.normalize(value)
        self.assertEqual(got["metadata"]["resolvedAt"], "<TIMESTAMP>")
        self.assertEqual(
            ladder_lib.normalize({"metadata": {"resolvedAt": {"epochMilliseconds": 5}}})["metadata"]["resolvedAt"],
            "<TIMESTAMP>",
        )


class LadderMergeTests(unittest.TestCase):
    def test_furthest_stage_stops_at_first_non_equal(self):
        apps = [{"name": "a", "kind": "recipe"}, {"name": "b", "kind": "extended"}]
        entries = {
            "document": {"a": {"status": "equal"}, "b": {"status": "different"}},
            "plan": {"a": {"status": "equal"}, "b": {"status": "equal"}},
            "requests": {"a": {"status": "different"}},
            "lifecycle": {},
        }
        rows = ladder_lib.merge_entries(apps, entries)
        self.assertEqual(rows["a"]["furthest"], "plan")
        self.assertEqual(rows["b"]["furthest"], "none")
        self.assertEqual(rows["a"]["stages"]["lifecycle"]["status"], "absent")
        summary = ladder_lib.summarize(apps, rows)
        self.assertEqual(summary["stage_status"]["document"]["equal"], 1)
        self.assertEqual(summary["stage_status"]["document"]["different"], 1)
        self.assertEqual(summary["furthest"], {"none": 1, "document": 0, "plan": 1, "requests": 0, "lifecycle": 0})

    def test_empty_stages_are_truthful_zeros(self):
        apps = [{"name": "a", "kind": "recipe"}]
        rows = ladder_lib.merge_entries(apps, {stage: None for stage in ladder_lib.STAGES})
        self.assertEqual(rows["a"]["furthest"], "none")
        summary = ladder_lib.summarize(apps, rows)
        self.assertEqual(summary["furthest"]["none"], 1)
        for stage in ladder_lib.STAGES:
            self.assertEqual(summary["stage_status"][stage]["absent"], 1)
            self.assertEqual(summary["stage_status"][stage]["equal"], 0)

    def test_invalid_result_rejected(self):
        with self.assertRaises(ValueError):
            ladder_lib.result_document("document", {"a": {"status": "pass"}})
        with self.assertRaises(ValueError):
            ladder_lib.result_document("bogus", {})


class LadderCommandTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.corpus = self.dir / "corpus"
        self.corpus.mkdir()
        (self.corpus / "corpus.json").write_text(json.dumps({
            "schema": 1,
            "apps": [
                {"name": "recipe/a", "kind": "recipe", "path": "/x/a"},
                {"name": "ext/b", "kind": "extended", "path": "/x/b"},
            ],
        }))
        self.ladder = str(HERE / "ladder")

    def run_ladder(self, *args):
        return subprocess.run(
            [sys.executable, self.ladder, "run", "--corpus", str(self.corpus), *args],
            capture_output=True, text=True, check=False,
        )

    def test_no_adapters_reports_truthful_zeros(self):
        proc = self.run_ladder("--adapter-dir", str(self.dir / "no-adapters"))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual(data["summary"]["apps"], 2)
        self.assertEqual(data["summary"]["stage_status"]["document"]["absent"], 2)
        self.assertEqual(data["summary"]["furthest"]["none"], 2)
        self.assertIn("document", proc.stderr)
        self.assertIn("equal", proc.stderr)

    def test_adapter_result_merges_and_table(self):
        adapter = self.dir / "document.json"
        result = self.dir / "doc-result.json"
        result.write_text(json.dumps({
            "schema": 1, "stage": "document", "candidate": {"name": "config"},
            "entries": {"recipe/a": {"status": "equal"}},
        }))
        adapter.write_text(json.dumps({
            "stage": "document", "owner": "config",
            "command": [sys.executable, "-c", f"import shutil; shutil.copyfile({str(result)!r}, __import__('sys').argv[__import__('sys').argv.index('--out')+1])"],
        }))
        proc = self.run_ladder("--adapter-dir", str(self.dir), "--table")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("recipe", proc.stdout + proc.stderr)
        json_proc = self.run_ladder("--adapter-dir", str(self.dir))
        data = json.loads(json_proc.stdout)
        self.assertEqual(data["apps"]["recipe/a"]["stages"]["document"]["status"], "equal")
        self.assertEqual(data["apps"]["recipe/a"]["furthest"], "document")
        self.assertEqual(data["apps"]["ext/b"]["stages"]["document"]["status"], "absent")
        self.assertEqual(data["summary"]["stage_status"]["document"]["equal"], 1)
        self.assertEqual(data["stages"]["document"]["source"].split(":")[0], "adapter")

    def test_failing_adapter_becomes_stage_error(self):
        (self.dir / "plan.json").write_text(json.dumps({"stage": "plan", "command": [sys.executable, "-c", "raise SystemExit(3)"]}))
        proc = self.run_ladder("--adapter-dir", str(self.dir))
        self.assertEqual(proc.returncode, 0)
        data = json.loads(proc.stdout)
        self.assertEqual(data["summary"]["stage_status"]["plan"]["error"], 2)
        self.assertTrue(all(e["status"] == "error" for e in data["stages"]["plan"]["entries"].values()))

    def test_stage_result_flag(self):
        result = self.dir / "plan-result.json"
        result.write_text(json.dumps({
            "schema": 1, "stage": "plan", "entries": {"recipe/a": {"status": "different", "detail": "plan differs"}},
        }))
        proc = self.run_ladder("--stage-result", f"plan={result}")
        self.assertEqual(proc.returncode, 0)
        data = json.loads(proc.stdout)
        self.assertEqual(data["apps"]["recipe/a"]["stages"]["plan"]["status"], "different")
        self.assertEqual(data["stages"]["plan"]["entries"]["recipe/a"]["detail"], "plan differs")


class DefaultAdapterTests(unittest.TestCase):
    def test_all_four_adapter_manifests_and_scripts_exist(self):
        for stage in ("document", "plan", "requests", "lifecycle"):
            manifest = json.loads((HERE / "ladder.d" / f"{stage}.json").read_text())
            self.assertEqual(manifest["stage"], stage)
            self.assertTrue(manifest["command"])
            script = REPO / manifest["command"][-1]
            self.assertTrue(script.is_file(), script)

    def test_missing_binary_is_error_not_skipped(self):
        with tempfile.TemporaryDirectory() as temp:
            corpus = Path(temp) / "corpus"
            corpus.mkdir()
            (corpus / "corpus.json").write_text(json.dumps({
                "schema": 1,
                "apps": [{"name": "recipe/a", "kind": "recipe", "recipe": "a"}],
            }))
            proc = subprocess.run(
                [sys.executable, str(HERE / "ladder"), "run", "--corpus", str(corpus)],
                capture_output=True, text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            data = json.loads(proc.stdout)
            for stage in ("document", "plan", "requests", "lifecycle"):
                self.assertEqual(data["stages"][stage]["entries"]["recipe/a"]["status"], "error")
                self.assertEqual(data["summary"]["stage_status"][stage]["skipped"], 0)

    def test_document_adapter_classifies_equal_wrong_and_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            apps = root / "apps"
            apps.mkdir()
            corpus_apps = []
            for name in ("good", "wrong", "refuse"):
                app_dir = apps / name
                app_dir.mkdir()
                ref = root / f"{name}.json"
                doc = {"name": name}
                ref.write_text(json.dumps({"ok": True, "document": doc}))
                corpus_apps.append({
                    "name": f"ext/{name}", "kind": "extended", "path": str(app_dir),
                    "home": str(root / "home"), "reference": str(ref),
                    "root_tokens": [[str(app_dir), "<APP_ROOT>"]],
                })
            corpus = root / "corpus.json"
            corpus.write_text(json.dumps({"schema": 1, "apps": corpus_apps}))
            binary = root / "fake-landofile"
            binary.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                "app = sys.argv[2]\n"
                "name = app.rsplit('/', 1)[-1]\n"
                "if name == 'wrong':\n"
                "    print(json.dumps({'name': 'other'}))\n"
                "elif name == 'refuse':\n"
                "    print(json.dumps({'tag': 'Unsupported', 'message': 'Unsupported thing foo', 'path': ['foo']}), file=sys.stderr)\n"
                "    raise SystemExit(2)\n"
                "else:\n"
                "    print(json.dumps({'name': name}))\n"
            )
            binary.chmod(0o755)
            out = root / "doc.json"
            proc = subprocess.run(
                [sys.executable, str(HERE / "ladder_adapters/document.py"),
                 "--binary", str(binary), "--corpus", str(corpus), "--out", str(out)],
                capture_output=True, text=True, timeout=60,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            entries = json.loads(out.read_text())["entries"]
            self.assertEqual(entries["ext/good"]["status"], "equal")
            self.assertEqual(entries["ext/good"]["classification"], "equal")
            self.assertEqual(entries["ext/wrong"]["status"], "different")
            self.assertEqual(entries["ext/wrong"]["classification"], "wrong-exit-0")
            self.assertEqual(entries["ext/refuse"]["status"], "different")
            self.assertEqual(entries["ext/refuse"]["classification"], "refused-by-name")


class ManifestAndCorpusTests(unittest.TestCase):
    def setUp(self):
        self.manifest = json.loads((HERE / "ladder-cases.json").read_text())

    def test_extended_manifest_coverage(self):
        cases = self.manifest["cases"]
        self.assertGreaterEqual(len(cases), 40)
        names = [c["name"] for c in cases]
        self.assertEqual(len(names), len(set(names)))
        flags = set()
        types = set()
        for case in cases:
            self.assertTrue(case["source"])
            if case.get("kind") == "starter":
                self.assertTrue((REPO / case["source"] / case["files_subdir"]).is_dir())
                self.assertTrue((REPO / case["landofile_source"]).is_file())
            else:
                self.assertTrue((REPO / case["source"] / ".lando.yml").is_file(), case["source"])
            for tag in case.get("tags", []):
                if tag in {"compose", "routes", "tooling", "events", "includes", "overrides", "envfile", "multi-service"}:
                    flags.add(tag)
                elif not tag.startswith("{"):
                    types.add(tag)
        self.assertEqual(
            flags & {"compose", "routes", "tooling", "events", "includes", "overrides", "envfile", "multi-service"},
            {"compose", "routes", "tooling", "events", "includes", "overrides", "envfile", "multi-service"},
        )
        self.assertGreaterEqual(len(types), 40)
        # Representative service families are present.
        for family in ("node", "php", "python", "ruby", "go", "dotnet", "static", "lando", "postgres", "mysql", "mariadb", "redis", "mailpit", "adminer", "nginx", "apache", "tomcat", "varnish", "rabbitmq"):
            self.assertTrue(any(t == family or t.startswith(family + ":") for t in types), family)
        self.assertIn("compose", flags)

    def test_corpus_generation_with_reference_oracle(self):
        bun = shutil.which("bun")
        if not bun or not (HERE / "oracle/plan.ts").is_file():
            self.skipTest("bun or plan.ts unavailable")
        missing = [
            relative
            for relative in ("node_modules", "core/src/plugins/generated/bundled.ts",
                             "core/src/cli/generated/bundled-command-descriptors.ts")
            if not (REPO / relative).exists()
        ]
        if missing:
            self.skipTest(
                "worktree is not bootstrapped: missing " + ", ".join(missing) +
                " (run `bun run bootstrap` before the corpus oracle test)"
            )
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            recipes = root / "recipes"
            for recipe in (REPO / "recipes").iterdir():
                if (recipe / "README.mdx").is_file():
                    d = recipes / recipe.name
                    d.mkdir(parents=True)
                    (d / ".lando.yml").write_text(f"name: {recipe.name}\nservices:\n  app:\n    type: compose\n    image: alpine\n")
            out = root / "corpus"
            proc = subprocess.run(
                [sys.executable, str(HERE / "ladder"), "corpus", "--out", str(out),
                 "--recipes-from", str(recipes), "--only", "ext/starter-static-site", "--jobs", "1"],
                capture_output=True, text=True, timeout=180,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            corpus = json.loads((out / "corpus.json").read_text())
            self.assertEqual(len(corpus["apps"]), 1)
            app = corpus["apps"][0]
            self.assertEqual(app["name"], "ext/starter-static-site")
            self.assertTrue(app["reference_ok"])
            reference = json.loads(Path(app["reference"]).read_text())
            self.assertTrue(reference["ok"])
            self.assertIn("document", reference)
            self.assertIn("plan", reference)
            self.assertTrue((out / "corpus.json").is_file())


if __name__ == "__main__":
    unittest.main()
