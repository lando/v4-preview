"""Build-time import of checked-in declarations. Never evaluate recipe or template code."""
import hashlib
import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]

# The renderer specializes these declarations. Any change to their behavior or
# output paths must be reviewed before the next build. These local build pins
# have no standing as an approval, source identity, or runnable digest.
RENDER_PINS = {
    "drupal-module": "6d4ab235427d481a24328287739543a01cbe1d9ee37304042c840556e5003a73",
    "hugo": "8c9fd9cb703ff84b34ea5f496f010ec3ecfc024957d8a34dec829947be7cc23c",
}


# Metadata/preview pins are deliberately outside the create allowlist.
DESCRIBE_PINS = {
    "mailpit": "b52f50ef56f624afb6ff0e78e4efa642e177e40a1378503941dd2400024e186e",
    "plugin": "c29ff670eb80ba732a1b951e515592facc1685edaf2d037dc4d0cc3e7e646762",
    "redis": "5a7a4fdd0f8555edf147c1ff5d7e7b015536cf2a33c78e97d8fffa51f29bd87a",
}


class ManifestLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError("Duplicate template manifest key")
        return result


def read(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected ordinary file: {path}")
    return path.read_bytes().decode("utf-8")


def children(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError(f"Expected ordinary directory: {directory}")
    return sorted(directory.iterdir())


def payload(directory):
    for path in children(directory):
        if path.is_dir():
            yield from payload(path)
        else:
            yield path, read(path)


def template(directory):
    name = directory.name
    if directory.is_symlink() or not re.fullmatch("[a-z0-9][a-z0-9-]*", name):
        raise ValueError(f"Invalid template directory: {directory}")
    source = yaml.load(read(directory / "template.yml"), Loader=ManifestLoader)
    if source["id"] != name or "assets" in source or "index" in source:
        raise ValueError(f"Invalid template identity or reserved field: {name}")
    source.setdefault("target", "new")
    steps = source.setdefault("steps", [])
    files = directory / "files"
    if files.is_symlink():
        raise ValueError(f"Refusing linked asset directory: {files}")
    if files.exists() and not any("files" in step for step in steps):
        steps.insert(0, {"files": {}})
    assets = {}
    for step in steps:
        if "files" not in step:
            continue
        if step["files"].setdefault("directory", "files") != "files":
            raise ValueError(f"Unsupported non-default asset directory: {name}")
        assets = {path.relative_to(files).as_posix(): body for path, body in payload(files)}
    source["assets"] = assets
    return source


def recipes(root):
    # As in scripts/build-bundled-recipes.ts, retain build order. Import only
    # the literal metadata fields. Options and computed config need a compiler.
    config = read(root / "core/build.config.ts")
    block = config.split("  bundledRecipes: [", 1)[1].split("]", 1)[0]
    entry = re.compile(r'\{ id: "([a-z0-9-]+)" \},')
    ids = entry.findall(block)
    if not ids or len(set(ids)) != len(ids) or entry.sub("", block).strip():
        raise ValueError("Expected a literal bundledRecipes list with unique IDs")
    for name in ids:
        text = read(root / "core/src/recipes/builtin" / name / "source.ts")
        result = {}
        for key in ("id", "title", "description", "version", "authors", "tags"):
            (value,) = re.findall(rf"^  {key}:\s*(.+),$", text, re.MULTILINE)
            result[key] = json.loads(value)
        if result["id"] != name:
            raise ValueError(f"Recipe ID differs from directory: {name}")
        yield result


def generate(root=ROOT):
    templates = [template(path) for path in children(root / "templates")]
    by_id = {item["id"]: item for item in templates}
    for name, expected in (RENDER_PINS | DESCRIBE_PINS).items():
        identity = json.dumps(by_id[name], sort_keys=True, separators=(",", ":")).encode()
        digest = hashlib.sha256(identity).hexdigest()
        if digest != expected:
            raise ValueError(f"Review native renderer for changed {name} declarations and assets ({digest})")
    index = json.loads(read(root / "source-index.json"))
    starters = []
    for path in children(root / "starters"):
        (entry,) = [item for item in index["entries"]
                    if item["kind"] == "template" and item["locator"].get("subdir") == f"starters/{path.name}"]
        starters.append({**template(path), "index": entry})
    return {"recipes": list(recipes(root)), "templates": templates, "starters": starters}


if __name__ == "__main__":
    print(json.dumps(generate(), ensure_ascii=False, separators=(",", ":")))
