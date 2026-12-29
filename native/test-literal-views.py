"""Check the pinned compare-stages guide and isolated literal-primary controls."""
import argparse
import json
import re
import runpy
import shutil
import subprocess
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

fixtures = runpy.run_path(str(ROOT / "test-authored.py"))
fixture_root = fixtures["fixture_root"]
snapshot = fixtures["snapshot"]
CANONICAL = ".lando.yml"
BASE = ".lando.base.yml"
# Collect data only. Include hidden components and reject any unrecognized command or hook.
AST = """
import {buildGuideScenarioAst} from "./scripts/build-guide-scenarios";
const [guide] = await buildGuideScenarioAst(process.cwd(), {onlyGuides: ["config-views"]});
if (guide.frontmatter.provider !== "test" ||
    (guide.frontmatter.platforms && !guide.frontmatter.platforms.includes("linux"))) throw Error();
console.log(JSON.stringify(guide.scenarios.filter(s => s.id === "compare-stages").map(s =>
  s.steps.map(step => step.components.map(c => [c.kind, c.props])))));
"""


def command(stage, path="primary"):
    source = ["--source", stage] if stage else []
    return ["app:config", *source, "--path", path, "--format=json"]


def exercise(label, files, argv, reference=None):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_bytes(content)
        before = snapshot(root)
        actual = run(ROOT / "dist/lando", argv, app, env)
        assert before == snapshot(root), label
        code, out, err = actual
        assert b"OpaqueCanary" not in out + err, label
        if reference is None:
            assert code == 2, (label, code)
            if "--format=json" in argv:
                assert not err, label
                response = json.loads(out)
                assert response["ok"] is False and "result" not in response, label
                assert response["error"]["_tag"] == "NativeUnsupportedError", label
            return
        expected = run(reference, argv, app, env)
        assert before == snapshot(root), label
        assert expected[0] == 0 and expected == actual, (label, expected, actual)
        return out.decode()


def guide(source, reference):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source).strip()
    assert revision == b"48d4e918701ed311fcef13826167c09619fdc4f2"
    assert not subprocess.check_output(["git", "status", "--porcelain"], cwd=source), "Dirty source checkout"
    bun = shutil.which("bun")
    assert bun, "Bun required for the pinned guide AST"
    with fixture_root() as root:
        rows = json.loads(subprocess.check_output([bun, "-e", AST], cwd=source, env=environment(str(root))))
    [steps] = rows
    setup, fixture = steps[0].pop(0)
    assert setup == "UseFixture" and fixture == {"name": "layered"}
    folder = source / "docs/guides/config-views/fixtures/layered"
    assert not folder.is_symlink() and {file.name for file in folder.iterdir()} == {BASE, CANONICAL}
    files = {}
    for file in folder.iterdir():
        assert not file.is_symlink() and file.is_file()
        files[file.name] = file.read_bytes()
    for stage, step in zip(("raw", "merged", None), steps, strict=True):
        (action, props), (verify, checks) = step
        argv = command(stage)
        assert action == "Run" and props == {"command": "lando " + " ".join(argv)}
        pattern = checks["expect"]["stdout"]["regex"]
        assert verify == "Verify" and checks == {**props, "expect": {"stdout": {"regex": pattern}}}
        exercise(f"compare-stages/{stage}/Run", files, argv, reference)
        out = exercise(f"compare-stages/{stage}/Verify", files, argv, reference)
        assert re.search(pattern, out), stage
    print("config-views/compare-stages: 6 invocations, 3 regex assertions")


RECIPE = b"""name: demo
recipe:
  id: "{{ 'lamp' }}"
"""


def variants():
    for name, field, layered in [
        ("api", "type: node:22", False),
        ("database", "type: postgres", True),
        ("frontend", "image: node:22", False),
        ("worker", "image: busybox", True),
        ("jobs", "image: busybox", False),
    ]:
        declaration = f"name: sample\nservices:\n  {name}:\n    {field}\n".encode()
        if name == "jobs":
            declaration += b"  storage:\n    type: postgres\n"
        primary = ("primary: \"{{ '" + name + "' }}\"\n").encode()
        files = {BASE: declaration, CANONICAL: primary} if layered else {CANONICAL: declaration + primary}
        yield "primary", name, files
    yield "primary", "api", {CANONICAL: b"""name: sample
services:
  api:
    type: node:22
primary: |-
  {{ 'api' }}
"""}
    yield "name", "orchard", {CANONICAL: b"""name: "{{ 'orchard' }}"
services:
  api:
    type: postgres
"""}
    yield "services.api.type", "node:22", {CANONICAL: b"""name: demo
services:
  api:
    type: "{{ 'node:22' }}"
"""}
    yield "recipe.id", "lamp", {CANONICAL: RECIPE}


def compare_variants(reference):
    count = 0
    for path, value, files in variants():
        expression = "{{ '" + value + "' }}"
        stages = ("raw", "merged") if path == "recipe.id" else ("raw", "merged", None, "resolved")
        for stage in stages:
            label = f"{path}/{value}/{stage}"
            out = exercise(label, files, command(stage, path), reference)
            result = json.loads(out)["result"]
            assert result["source"] == (stage or "resolved") and result["path"] == path, label
            if stage == "raw":
                layers = result["layers"]
                expected = ["base", "canonical"] if BASE in files else ["canonical"]
                assert [row["layer"] for row in layers] == expected, label
                if BASE in files:
                    assert "document" not in layers[0]
                assert layers[-1]["document"] == expression, label
            else:
                assert result["value"] == (expression if stage == "merged" else value), label
            count += 1
    print(f"{count} synthetic literal comparisons")


def guards():
    base = b"name: sample\nservices:\n  api:\n    type: node:22\n"
    primary = b"primary: \"{{ 'api' }}\"\n"
    doc = base + primary
    invalid = {
        "lookup": base + b'primary: "{{ app.name }}"\n',
        "function": base + b'primary: "{{ default(env.OpaqueCanary, \'api\') }}"\n',
        "missing": base + b'primary: "{{ \'absent\' }}"\n',
        "interpolation": base + b'primary: "pre-{{ \'api\' }}"\n',
        "multiple": base + b'primary: "{{ \'a\' }}{{ \'pi\' }}"\n',
        "sibling-expression": base + b"""  worker:
    type: "{{ 'postgres' }}"
""" + primary,
        "unsupported-image": base.replace(b"type: node:22", b"image: synthetic:1") + primary,
        "unsupported-type": base.replace(b"type: node:22", b"type: unknown") + primary,
        "secret": base + b"  sibling:\n    environment: {TOKEN: OpaqueCanary}\n" + primary,
        "anchor": base + primary.replace(b"primary:", b"primary: &target"),
        "include": doc + b"includes: [./OpaqueCanary.yml]\n",
        "unknown": doc + b"other: OpaqueCanary\n",
        "mixed": base + b"    image: busybox\n" + primary,
        "reserved": doc.replace(b"api", b"constructor"),
        "alias": base + b"primary: *target\n",
        "tag": base + primary.replace(b"primary:", b"primary: !custom"),
        "duplicate": doc + primary,
        "multi-document": doc + b"---\nname: OpaqueCanary\n",
    }
    for stage in (None, "resolved"):
        yield f"{stage}/recipe", {CANONICAL: RECIPE}, command(stage, "recipe.id")
    for stage in ("raw", "merged", None):
        for label, content in invalid.items():
            yield f"{stage}/{label}", {CANONICAL: content}, command(stage)
        argv = command(stage)
        private = base + b"  sidecar:\n    environment: {TOKEN: OpaqueCanary}\n"
        yield f"{stage}/shadow", {BASE: base + b"primary: api\n", CANONICAL: primary}, argv
        yield f"{stage}/private-base", {BASE: private, CANONICAL: primary}, argv
        yield f"{stage}/local", {BASE: base, CANONICAL: primary, ".lando.local.yml": b"name: other\n"}, argv
        yield f"{stage}/unselected", {CANONICAL: doc}, command(stage, "services.api.type")
        yield f"{stage}/trust", {CANONICAL: doc}, [*argv, "--trust-project"]
        yield f"{stage}/broad", {CANONICAL: doc}, [*argv[:-3], "--format=json"]
        yield f"{stage}/wildcard", {CANONICAL: doc}, [*argv[:-2], "services.*.type", "--format=json"]
        yield f"{stage}/yaml", {CANONICAL: invalid["lookup"]}, [*argv[:-1], "--format=yaml"]


def main():
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    reference = args.reference.resolve(strict=True)
    guide(args.source.resolve(strict=True), reference)
    compare_variants(reference)
    controls = list(guards())
    for label, files, argv in controls:
        exercise(label, files, argv)
    print(f"{len(controls)} literal refusals")


if __name__ == "__main__":
    main()
