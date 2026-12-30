"""Native refusal controls from config-views. No scenario execution, YAML writeback or parity claim."""
import argparse
import hashlib
import json
import runpy
import shutil
import subprocess
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

fixtures = runpy.run_path(str(ROOT / "test-authored.py"))
fixture_root = fixtures["fixture_root"]
snapshot = fixtures["snapshot"]

# Parse the pinned scenarios as data only. Neither commands nor library code become executable.
AST = """
import {buildGuideScenarioAst} from "./scripts/build-guide-scenarios";
const [guide] = await buildGuideScenarioAst(process.cwd(), {onlyGuides: ["config-views"]});
if (guide.frontmatter.provider !== "test" ||
    (guide.frontmatter.platforms && !guide.frontmatter.platforms.includes("linux"))) throw Error();
const ids = ["quoted-key-and-index-selectors", "portable-yaml"];
console.log(JSON.stringify(ids.map(id => guide.scenarios.filter(s => s.id === id).map(s =>
  s.steps.map(step => step.components.map(c => [c.kind, c.props]))))));
"""
DOTTED = 'services.web.environment["x.dotted"]'
SELECTORS = [
    ("Run", "get", DOTTED),
    ("Verify", "get", DOTTED),
    ("Verify", "get", "tooling.test.cmds[0]"),
    ("Verify", "get", 'services.web.environment["0"]'),
    ("Verify", "describe", DOTTED),
]
BROAD = [
    ["app:config", "--source", "merged", "--format=json"],
    ["app:config", "--source", "merged", "--format=yaml"],
    ["app:config", "--format=yaml"],
]
# The library step is never evaluated. Pin its text to catch changes to the
# synthetic input, first three invocations, or the position of the writeback.
PORTABLE_STEP = "0d847d1e9a499696d5eaed66ec444fbe6b5bc75b23d2073c619ec5341ccc4464"
PORTABLE_INPUT = "\n".join([
    "name: portable-yaml",
    "services:",
    "  web:",
    "    type: node:22",
    "    environment:",
    '      FLAG: "off"',
    r'      MOTTO: "first\u2028second\u007f"',
    "      LABEL: word\u00a0#42",
    "      " + "A" * 1025 + ": value",
    "",
]).encode()


def pinned_inputs(source):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source).strip()
    assert revision == b"48d4e918701ed311fcef13826167c09619fdc4f2"
    assert not subprocess.check_output(["git", "status", "--porcelain"], cwd=source), "Dirty source checkout"
    bun = shutil.which("bun")
    assert bun, "Bun required for the pinned guide AST"
    with fixture_root() as root:
        rows = json.loads(subprocess.check_output([bun, "-e", AST], cwd=source, env=environment(str(root))))
    [[selectors]], [[[(action, props)]]] = rows
    assert action == "Run" and props.keys() == {"runtime", "code", "displayCode"}
    assert props["runtime"] == "library" and props["displayCode"] == "lando " + " ".join(BROAD[1])
    assert hashlib.sha256(props["code"].encode()).hexdigest() == PORTABLE_STEP
    fixture, *commands = selectors
    assert fixture == ["UseFixture", {"name": "selector-paths"}]
    for (kind, attrs), (expected, verb, path) in zip(commands, SELECTORS, strict=True):
        assert kind == expected and attrs["command"] == f"lando app:config {verb} '{path}' --format=json"
        if kind == "Verify":
            assert attrs.keys() == {"command", "expect"} and attrs["expect"].keys() == {"stdout"}
            assert attrs["expect"]["stdout"].keys() == {"regex"}
        else:
            assert attrs.keys() == {"command"}
    directory = source / "docs/guides/config-views/fixtures/selector-paths"
    [file] = directory.iterdir()
    assert not directory.is_symlink() and file.name == ".lando.yml" and not file.is_symlink() and file.is_file()
    return file.read_bytes()


def refuse(content, commands):
    # Require the entire fixed refusal, not just its tag, to catch any input disclosure.
    message = "This operation is unavailable in the native preview."
    remedy = "This build cannot do this. Change or remove the options you passed, or use another command."
    expected = {
        "apiVersion": "v4", "command": "cli:native", "ok": False,
        "error": {"_tag": "NativeUnsupportedError", "message": message, "remediation": remedy},
        "warnings": [], "deprecations": [],
    }
    machine = (json.dumps(expected, separators=(",", ":")) + "\n").encode()
    plain = f"{message} {remedy}\n".encode()
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        (app / ".lando.yml").write_bytes(content)
        before = snapshot(root)
        for index, argv in enumerate(commands, 1):
            result = run(ROOT / "dist/lando", argv, app, env)
            assert before == snapshot(root), f"Fixture changed at invocation {index}"
            refusal = (2, machine, b"") if argv[-1] == "--format=json" else (2, b"", plain)
            assert result == refusal, f"Unexpected refusal at invocation {index}"


def main():
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    content = pinned_inputs(args.source.resolve(strict=True))
    refuse(content, [["app:config", verb, path, "--format=json"] for _, verb, path in SELECTORS])
    refuse(PORTABLE_INPUT, BROAD)
    print("Native refusals only: 5 selector invocations, 3 portable output invocations. No writeback or reread.")


if __name__ == "__main__":
    main()
