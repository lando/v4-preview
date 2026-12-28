"""Regression checks for the build inputs, independent of the compiled CLI."""
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import unittest

from catalog import ROOT, generate, template
from recipes import PINS, recipe_data


class CatalogTests(unittest.TestCase):
    def test_recipe_sources(self):
        recipes = generate()["recipes"]
        imports = ROOT / "core/src/recipes/builtin/source-catalog.ts"
        ids = re.findall(r'^  \["([a-z0-9-]+)", \w+\],$', imports.read_text(), re.MULTILINE)
        self.assertEqual(len(ids), 28)
        self.assertEqual([recipe["id"] for recipe in recipes], ids)
        for recipe in recipes:
            self.assertEqual(recipe["version"], "0.1.0")
            self.assertTrue(recipe["title"] and recipe["description"] and recipe["tags"])
            self.assertEqual(recipe["authors"], ["Lando Core Team"])

    def test_exact_payload_bytes_and_separate_index(self):
        catalog = generate()
        self.assertEqual([item["id"] for item in catalog["templates"]], [
            "drupal-module", "hugo", "mailpit", "mean", "node-postgres", "plugin", "rails", "redis",
        ])
        starter, = catalog["starters"]
        self.assertEqual(starter["id"], "static-site")
        self.assertEqual([starter["index"]], json.loads((ROOT / "source-index.json").read_bytes())["entries"])
        for group, count in (("templates", 13), ("starters", 3)):
            actual = {ROOT / group / item["id"] / "files" / name: body.encode()
                      for item in catalog[group] for name, body in item["assets"].items()}
            expected = {path: path.read_bytes() for path in (ROOT / group).glob("*/files/**/*") if path.is_file()}
            self.assertEqual(len(expected), count)
            self.assertEqual(actual, expected)

    def test_unreviewed_lando_changes_block_build(self):
        for item in generate()["templates"]:
            if item["id"] in PINS:
                item["steps"].append({"message": "unreviewed step"})
                with self.assertRaisesRegex(ValueError, "Review"):
                    recipe_data(ROOT, item)

    def test_duplicate_manifest_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "sample"
            directory.mkdir()
            (directory / "template.yml").write_text("id: wrong\nid: sample\n")
            with self.assertRaisesRegex(ValueError, "Duplicate"):
                template(directory)

    def test_only_ordinary_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "sample"
            files = directory / "files"
            files.mkdir(parents=True)
            manifest = directory / "template.yml"
            manifest.write_text("id: sample\n")
            asset = files / "asset"
            for target in (manifest, files, directory / "absent"):
                asset.symlink_to(target)
                with self.assertRaises(ValueError):
                    template(directory)
                asset.unlink()
            os.mkfifo(asset)
            with self.assertRaises(ValueError):
                template(directory)

    def test_changed_runnable_declarations_block_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copytree(ROOT / "templates", root / "templates")
            manifest = root / "templates/hugo/template.yml"
            with manifest.open("a") as handle:
                handle.write("  - message: Extra step\n")
            with self.assertRaisesRegex(ValueError, "changed hugo"):
                generate(root)


if __name__ == "__main__":
    unittest.main()
