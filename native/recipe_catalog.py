"""Refresh from a trusted codegen checkout with python3 recipe_catalog.py PATH.
Normal native builds only read the checked-in JSON. No recipe code is executed.
"""
import argparse
import json
import re
import subprocess
from pathlib import Path

CATALOG = Path(__file__).with_suffix(".json")

# Match initOptionPrompts, including inferred options and inherited declarations.
EXTRACT = """
import { BUNDLED_RECIPES } from "./scaffold/src/generated/bundled-recipes.ts";
import { initOptionPrompts } from "./core/src/cli/commands/init-option-answers.ts";
const entries = BUNDLED_RECIPES.map(({id, source, manifest}) => ({
  id, title: manifest.title, description: manifest.description,
  version: manifest.version, source, tags: manifest.tags ?? [],
  prompts: initOptionPrompts(manifest).map(p => ({
    name: p.name, type: p.type, message: p.message,
    default: p.default === undefined ? undefined : String(p.default),
    choices: p.choices?.map(c => String(typeof c === "object" && c !== null ? c.value : c)),
    constraints: p.constraints?.length ? p.constraints : undefined,
  })),
  files: (manifest.files ?? []).map(f => f.dest),
}));
console.log(JSON.stringify(entries));
"""


def encode(entries):
    ids = set()
    for item in entries:
        name = item["id"]
        if name in ids or not re.fullmatch("[a-z0-9][a-z0-9-]*", name):
            raise ValueError(f"Invalid or duplicate recipe id {name!r}")
        ids.add(name)
        if not all(item[key].isprintable() for key in ("title", "description")):
            raise ValueError(f"Invalid recipe label for {name}")
    data = json.dumps(entries, ensure_ascii=False, separators=(",", ":"))
    if not ids or '"#' in data or not data.isprintable():
        raise ValueError("Invalid embedded recipe data")
    return data


def emit(out):
    data = encode(json.loads(CATALOG.read_text()))
    print('fn recipe_catalog() -> str { r#"' + data + '"# }', file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    args = parser.parse_args()
    rows = json.loads(subprocess.check_output(["bun", "-e", EXTRACT], cwd=args.checkout))
    encode(rows)
    CATALOG.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
