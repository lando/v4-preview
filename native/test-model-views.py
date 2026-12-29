"""Compare scalar app:config selectors with a bootstrapped source and compiled reference."""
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
# Read the complete scenario, including hidden components. No guide command is executed.
AST = """
import {buildGuideScenarioAst} from "./scripts/build-guide-scenarios";
const [guide] = await buildGuideScenarioAst(process.cwd(), {onlyGuides: ["config-views"]});
if (guide.frontmatter.provider !== "test" ||
    (guide.frontmatter.platforms && !guide.frontmatter.platforms.includes("linux"))) throw Error();
console.log(JSON.stringify(guide.scenarios.filter(s => s.id === "inspect-invalid").map(s =>
  s.steps.map(step => step.components.map(c => [c.kind, c.props])))));
"""
BASE = b"name: sample\n"
API = b"services:\n  api:\n    type: node:22\n"
INVALID = BASE + b"runtime: wrong\n"


def command(path, source="merged", fmt="json"):
    selector = ["--path", path] if path else []
    return ["app:config", "--source", source, *selector, f"--format={fmt}"]


def exercise(label, content, argv, reference=None, extra=None):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        (app / ".lando.yml").write_bytes(content)
        if extra:
            (app / extra).write_bytes(b"name: OpaqueCanary\n")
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
        assert expected[0] == 0 and actual == expected, (label, actual, expected)
        return out.decode()


def guide(source, reference):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source).strip()
    assert revision == b"48d4e918701ed311fcef13826167c09619fdc4f2"
    bun = shutil.which("bun")
    assert bun, "Bun required for the pinned guide AST"
    with fixture_root() as root:
        rows = json.loads(subprocess.check_output([bun, "-e", AST], cwd=source, env=environment(str(root))))
    [[[(setup, fixture), (action, props), (verify, checks)]]] = rows
    argv = command("runtime")
    assert setup == "UseFixture" and fixture == {"name": "invalid"}
    assert action == "Run" and props == {"command": "lando " + " ".join(argv)}
    pattern = checks["expect"]["stdout"]["regex"]
    assert verify == "Verify" and checks == {**props, "expect": {"stdout": {"regex": pattern}}}
    directory = source / "docs/guides/config-views/fixtures/invalid"
    [file] = directory.iterdir()
    assert not directory.is_symlink() and not file.is_symlink() and file.is_file() and file.name == ".lando.yml"
    content = file.read_bytes()
    exercise("inspect-invalid/Run", content, argv, reference)
    result = exercise("inspect-invalid/Verify", content, argv, reference)
    assert re.search(pattern, result)
    print("config-views/inspect-invalid: 2 invocations, 1 regex assertion")


def reference_boundary(reference):
    # Establish why merged inspection cannot imply effective validity.
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for value in ("wrong", "4"):
            (app / ".lando.yml").write_text(f"name: sample\nruntime: {value}\n")
            before = snapshot(root)
            argv = command("runtime", "resolved")
            code, out, err = run(reference, argv, app, env)
            assert code == 1 and not err and before == snapshot(root)
            error = json.loads(out)["error"]
            assert error["_tag"] == "LandofileValidationError"
            [issue] = error["issues"]
            assert issue["reason"] == "key.renamed" and issue["path"] == ["runtime"]
            assert issue["message"] == '"runtime" was removed.'
    print("Reference rejected both resolved runtime declarations")


def variants():
    for value in ("wrong", 3, 4, "invalid", "legacy", "v3", "v4"):
        yield BASE + f"runtime: {value}\n".encode(), "merged", "runtime", value
    for field, path, value in [
        (b"recipe: wordpress\n", "recipe", "wordpress"),
        (b"recipe:\n  id: lamp\n", "recipe.id", "lamp"),
    ]:
        yield BASE + field, "merged", path, value
        yield BASE + field + API, "merged", "services.api.type", "node:22"
    yield INVALID + API, "merged", "services.api.type", "node:22"
    yield BASE + b"primary: api\n" + API.replace(b"node:22", b"node:24"), "merged", "services.api.type", "node:24"
    for service in ("node:22", "postgres"):
        content = BASE + b"primary: api\n" + API.replace(b"node:22", service.encode())
        for source in ("merged", "resolved"):
            yield content, source, "primary", "api"
            yield content, source, "services.api.type", service


def refusals():
    yield "resolved-runtime", INVALID, command("runtime", "resolved"), None
    yield "resolved-four", BASE + b"runtime: 4\n", command("runtime", "resolved"), None
    yield "resolved-recipe", BASE + b"recipe: wordpress\n", command("recipe", "resolved"), None
    yield "resolved-record", BASE + b"recipe: {id: lamp}\n", command("recipe.id", "resolved"), None
    newer = BASE + b"primary: api\n" + API.replace(b"node:22", b"node:24")
    yield "unresolved-service", newer, command("services.api.type", "resolved"), None
    yield "missing-primary", INVALID + b"primary: absent\n" + API, command("primary"), None
    yield "unknown-service", INVALID + API, command("services.absent.type"), None
    yield "record", BASE + b"recipe: {id: lamp}\n", command("recipe"), None
    yield "options", BASE + b"recipe: {id: lamp, options: {value: OpaqueCanary}}\n", command("recipe.id"), None
    yield "large", INVALID + b"#" + b"a" * 16384, command("runtime"), None
    many = b"".join(f"  api{i}: {{type: postgres}}\n".encode() for i in range(17))
    yield "many-services", INVALID + b"services:\n" + many, command("runtime"), None
    yield "get", INVALID, ["app:config", "get", "runtime", "--source=merged", "--format=json"], None
    yield "raw", INVALID, command("runtime", "raw"), None
    yield "yaml", INVALID, command("runtime", fmt="yaml"), None
    yield "broad", INVALID, command(None), None
    yield "unknown-selector", INVALID, command("missing"), None
    yield "layer", INVALID, command("runtime"), ".lando.local.yml"
    yield "dotenv", INVALID, command("runtime"), ".env"
    for label, field in [
        ("expression", b"runtime: '{{ app.name }}'"),
        ("environment", b"runtime: wrong\nservices:\n  api:\n    type: node:22\n    environment: {TOKEN: OpaqueCanary}"),
        ("anchor", b"runtime: &origin wrong"),
        ("alias", b"runtime: &origin wrong\nrecipe: *origin"),
        ("sensitive", b"runtime: secret"),
        ("unknown-label", b"runtime: bogus"),
        ("unknown", b"runtime: wrong\nextra: OpaqueCanary"),
        ("boolean", b"runtime: true"),
        ("number", b"runtime: 5"),
        ("list", b"runtime: [wrong]"),
        ("mapping", b"runtime: {id: wrong}"),
    ]:
        yield label, BASE + field + b"\n", command("runtime"), None
    for path, content in [("runtime", INVALID + API), ("recipe.id", BASE + b"recipe: {id: wordpress}\n")]:
        for field in [b"secrets: {SAMPLE: OpaqueCanary}", b"includes: [./other.yml]",
                      b"tooling: {test: {cmd: OpaqueCanary}}", b"x-meta: OpaqueCanary"]:
            yield f"{path}/{field!r}", content + field + b"\n", command(path), None
    for value in ("OpaqueCanary", "false", "17", "[lamp]"):
        yield "recipe-" + value, BASE + f"recipe: {value}\n".encode(), command("recipe"), None
    for value in ("unknown", "17", "false"):
        yield "type-" + value, INVALID + API.replace(b"node:22", value.encode()), command("services.api.type"), None


def main():
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    reference = args.reference.resolve(strict=True)
    guide(args.source.resolve(strict=True), reference)
    reference_boundary(reference)
    comparisons = list(variants())
    for i, (content, source, path, value) in enumerate(comparisons):
        label = f"variant/{i}/{source}/{path}"
        out = exercise(label, content, command(path, source), reference)
        result = json.loads(out)["result"]
        assert result["source"] == source and result["path"] == path, label
        assert type(result["value"]) is type(value) and result["value"] == value, label
    guards = list(refusals())
    for label, content, argv, extra in guards:
        exercise(label, content, argv, extra=extra)
    print(f"{len(comparisons)} scalar comparisons, {len(guards)} refusals")


if __name__ == "__main__":
    main()
