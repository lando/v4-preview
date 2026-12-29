"""Compare public selected values and round-trip envelopes through YAML 1.1."""
import argparse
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
CANON = ".lando.yml"
BASE = ".lando.base.yml"
APP = "name: sample\n"
API = "services:\n  api:\n    type: node:22\n"
LITERAL = "primary: \"{{ 'api' }}\"\n"
ROUNDTRIP = """
import {parse} from 'yaml';
import assert from 'node:assert/strict';
for (const [json, yaml] of JSON.parse(await Bun.stdin.text())) {
  assert.deepStrictEqual(parse(yaml, {version: '1.1'}), json);
}
"""


def cases():
    for key in ["--path", "get"]:
        yield {CANON: APP + "runtime: wrong\n"}, "merged", key, "runtime"
        yield {CANON: APP + "runtime: 4\n"}, "merged", key, '["runtime"]'
        yield {CANON: APP + "recipe: lamp\n"}, "merged", key, '["recipe"]'
        yield {CANON: APP + "recipe: {id: wordpress}\n"}, "merged", key, 'recipe["id"]'
        for stage in ("merged", "resolved"):
            yield {CANON: APP + "primary: api\n" + API}, stage, key, 'services["api"].type'
            yield {CANON: APP + "primary: api\n" + API}, stage, key, '["primary"]'
        for stage in ("raw", "merged", "resolved"):
            yield {CANON: APP + API + LITERAL}, stage, key, "primary"
            yield {BASE: APP + API, CANON: LITERAL}, stage, key, '["primary"]'
            typed = API.replace("node:22", '''"{{ 'postgres' }}"''')
            yield {CANON: APP + typed}, stage, key, '["services"].api["type"]'
        for stage in ("raw", "merged"):
            yield {CANON: APP + '''recipe:\n  id: "{{ 'lamp' }}"\n'''}, stage, key, '["recipe"]["id"]'
    yield {CANON: APP + API + LITERAL}, "merged", "--path", r'["pr\u0069mary"]'
    yield {CANON: '''name: "{{ 'off' }}"\n''' + API}, "resolved", "get", '["name"]'
    # Existing authored selector semantics. A quoted dotted key is one
    # segment. A quoted numeric map key and a sequence index are distinct.
    data = {CANON: APP + 'x-list: ["off", null]\nx-map: {"0": zero, "a.b": first}\n'}
    for path in ('x-map["0"]', 'x-map["a.b"]', 'x-list[0]', 'x-list[1]', 'x-list[2]'):
        yield data, "merged", "get", path


def compare(files, stage, key, path, reference):
    with fixture_root() as root:
        env = environment(str(root))
        (root / ".lando.stop").touch()
        app = root / "app"
        app.mkdir()
        for name, content in files.items():
            (app / name).write_text(content)
        before = snapshot(root)
        pair = []
        for fmt in ("json", "yaml"):
            argv = ["app:config", key, path, "--source", stage, "--format=" + fmt]
            actual = run(ROOT / "dist/lando", argv, app, env)
            assert before == snapshot(root), argv
            expected = run(reference, argv, app, env)
            assert before == snapshot(root), argv
            assert expected[0] == 0 and actual == expected, (argv, actual, expected)
            pair.append(actual[1].decode())
        document = json.loads(pair[0])
        result = document["result"]
        assert result["source"] == stage and result["key" if key == "get" else "path"] == path
        if path == "x-list[1]":
            assert result["value"] is None
        if path == "x-list[2]":
            assert "value" not in result
        return document, pair[1]


def guards():
    yield APP, ""
    model = APP + "runtime: wrong\n" + API
    for path in ('["recipe.id"]', '["services.api.type"]', 'services["api.type"]',
                 'services[0].type', 'services["missing"].type', 'services.api', 'runtime[0]',
                 'services.*.type', '["runtimE"]', 'services["api"].environment'):
        yield model, path
    for path in ('x-map[0]', 'x-list["0"]'):
        yield APP + 'x-list: [a]\nx-map: {"0": zero}\n', path
    for extra in ("includes: [./OpaqueCanary]", "secrets: {id: OpaqueCanary}", "x-note: OpaqueCanary"):
        yield model + extra + "\n", '["runtime"]'
    yield model + "    environment: {TOKEN: OpaqueCanary}\n", '["runtime"]'
    yield APP + API + 'primary: "{{ env.OpaqueCanary }}"\n', '["primary"]'


def main():
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    reference = args.reference.resolve(strict=True)
    assert subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source).strip() == b"48d4e918701ed311fcef13826167c09619fdc4f2"
    assert not subprocess.check_output(["git", "status", "--porcelain"], cwd=source)
    pairs = [compare(*case, reference) for case in cases()]
    with fixture_root() as root:
        subprocess.run([shutil.which("bun"), "-e", ROUNDTRIP], cwd=source, env=environment(str(root)),
                       input=json.dumps(pairs).encode(), check=True)
    print(f"{2 * len(pairs)} exact CLI comparisons, {len(pairs)} YAML 1.1 round trips")
    refuse = runpy.run_path(str(ROOT / "test-portable-boundaries.py"))["refuse"]
    denied = 0
    for content, path in guards():
        commands = [["app:config", key, path, "--source", "merged", "--format=" + fmt]
                    for key in ("get", "--path") for fmt in ("json", "yaml")]
        refuse(content.encode(), commands)
        denied += len(commands)
    print(f"{denied} unsafe or unsupported selectors refused")


if __name__ == "__main__":
    main()
