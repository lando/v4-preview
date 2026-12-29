"""Separate Linux guide controls. Run after build.sh with a bootstrapped reference source."""
import argparse
import json
import re
import runpy
import shutil
import subprocess
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

views = runpy.run_path(str(ROOT / "test-authored.py"))
snapshot = views["snapshot"]
fixture_root = views["fixture_root"]
COMMAND = ["app:config:lint", "--format=json"]
SELECTED = {
    "canonical-working-dir", "key-renamed-working-directory", "key-renamed-dockerfile-inline",
    "build-empty", "build-unsupported-key", "build-dockerfile-conflict",
}
# Collect data only. Never run authored guide commands, library code or setup hooks.
AST = """
import {buildGuideScenarioAst} from "./scripts/build-guide-scenarios";
const [guide] = await buildGuideScenarioAst(process.cwd(), {onlyGuides: ["config-lint"]});
if (guide.frontmatter.provider !== "test" || !guide.frontmatter.platforms.includes("linux")) throw Error();
console.log(JSON.stringify(guide.scenarios.map(s => [s.id, s.steps.map(step =>
  step.components.map(c => [c.kind, c.props]))])));
"""


def compare(reference, content, code, label):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        (app / ".lando.yml").write_bytes(content)
        before = snapshot(root)
        native = run(ROOT / "dist/lando", COMMAND, app, env)
        assert before == snapshot(root), label
        if reference is None:
            assert native[0] == code and not native[2] and b"OpaqueCanary" not in native[1], label
            response = json.loads(native[1])
            assert response["error"]["_tag"] == "NativeUnsupportedError" and "result" not in response, label
            return
        expected = run(reference, COMMAND, app, env)
        assert before == snapshot(root), label
        assert expected[0] == code and native == expected, label
        return native[1].decode()


def guides(source, reference):
    with fixture_root() as root:
        bun = shutil.which("bun")
        assert bun, "Bun required for the pinned guide AST"
        rows = json.loads(subprocess.check_output([bun, "-e", AST], cwd=source, env=environment(str(root))))
    seen = set()
    checks = 0
    for name, steps in rows:
        if name not in SELECTED:
            continue
        assert name not in seen
        seen.add(name)
        # Fail if a hidden assertion, step, environment or command is added.
        [((setup, fixture), (verify, props))] = steps
        assert setup == "UseFixture" and fixture == {"name": name}
        assert verify == "Verify" and props["command"] == "lando " + " ".join(COMMAND)
        assert props.keys() <= {"command", "expectExit", "expect"}
        assert props["expect"].keys() == {"stdout"}
        patterns = props["expect"]["stdout"]
        assert patterns.keys() <= {"regex", "not"}
        folder = source / "docs/guides/config-lint/fixtures" / name
        [file] = folder.iterdir()
        assert not folder.is_symlink() and file.name == ".lando.yml" and not file.is_symlink() and file.is_file()
        out = compare(reference, file.read_bytes(), props.get("expectExit", 0), name)
        assert re.search(patterns["regex"], out), name
        checks += 1
        if "not" in patterns:
            assert patterns["not"].keys() == {"regex"}
            assert not re.search(patterns["not"]["regex"], out), name
            checks += 1
    assert seen == SELECTED and checks == 11
    print(f"{len(seen)} Linux guide scenarios, {len(seen)} invocations, {checks} regex assertions")


def controls(reference):
    prefix = "name: sample\nservices:\n  worker:\n    image: busybox\n    "
    for i, (field, status) in enumerate([
        ("working_dir: /srv/site", 0),
        ('"workingDirectory": /opt/site', 1),
        ("build: {dockerfile_inline: FROM busybox, dockerfile: Containerfile}", 1),
        ('build: {"dockerfileInline": FROM busybox}', 1),
        ("build: {buildContext: local}", 1),
        ("build: {unknownBuildKey: value}", 1),
    ]):
        compare(reference, (prefix + field + "\n").encode(), status, f"variant/{i}")
    refusals = [
        "build: {OpaqueCanary: value}", "build: {apiKey: OpaqueCanary}",
        "build: {args: OpaqueCanary}", "build: {dockerfileInline: '{{ OpaqueCanary }}'}",
        "build: {}\n    workingDirectory: /srv", "build: {}\n    build: {}",
        "working_dir: '{{ OpaqueCanary }}'", "working_dir: /srv\n    environment: {FOO: null}",
        "build: {}\nlando: '>=4'", "build: {}\nincludes: [./external.yml]",
        "build: {}\n  other: {image: alpine}", "build: {<<: {dockerfileInline: FROM alpine}}",
        "working_dir: /srv\n    command: OpaqueCanary", "build: {dockerfileInline: null}",
    ]
    for i, field in enumerate(refusals):
        compare(None, (prefix + field + "\n").encode(), 2, f"refusal/{i}")
    print(f"6 differential variants, {len(refusals)} native refusals")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    reference = args.reference.resolve(strict=True)
    guides(args.source.resolve(strict=True), reference)
    controls(reference)
