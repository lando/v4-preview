"""Linux installation schema differential and test-only probes for refused host operations."""
import argparse
import json
import re
import runpy
import shutil
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

views = runpy.run_path(str(ROOT / "test-authored.py"))
snapshot = views["snapshot"]
fixture_root = views["fixture_root"]
HTTP = "LANDO_ROUTER_HTTP_PORT"
HTTPS = "LANDO_ROUTER_HTTPS_PORT"
CANARY = "OpaqueCanary"
SCENARIOS = {
    "installation-config": ["", "", ""],
    "find-roots": ["get userCacheRoot", "get userCacheRoot", "get userDataRoot"],
    "describe-key": ["describe router.httpPort"] * 2,
    "raw-file-view": ["--source raw"] * 2,
    "attribute-router-port-clash": ["validate"],
}
AST = """
import {readExecutableGuide} from "./scripts/guides/cases.ts";
const guide = await readExecutableGuide(process.cwd(), "docs/guides/config/global-config.mdx");
if (guide.frontmatter.provider !== "test" || guide.frontmatter.id !== "global-config") throw Error();
console.log(JSON.stringify(guide.scenarios.map(s => [s.id, s.steps.map(step =>
  step.components.map(c => [c.kind, c.props]))])));
"""


def guide_cases(source):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source).decode().strip()
    assert revision == "48d4e918701ed311fcef13826167c09619fdc4f2"
    assert not subprocess.check_output(["git", "status", "--porcelain"], cwd=source)
    with fixture_root() as root:
        bun = shutil.which("bun")
        assert bun
        rows = json.loads(subprocess.check_output([bun, "-e", AST], cwd=source, env=environment(str(root))))
    seen = set()
    for name, steps in rows:
        if name not in SCENARIOS:
            continue
        assert name not in seen
        seen.add(name)
        [step] = steps
        for index, ((kind, props), command) in enumerate(zip(step, SCENARIOS[name], strict=True)):
            args = ["config", *command.split(), "--format=json"]
            assert props["command"] == "lando " + " ".join(args)
            clash = command == "validate"
            assert props.get("env", {}) == ({HTTPS: "80"} if clash else {})
            assert props.get("expectExit", 0) == int(clash)
            assert props.keys() <= {"command", "expect", "env", "expectExit"}
            if index or clash:
                assert kind == "Verify" and props["expect"].keys() == {"stdout"}
                assert props["expect"]["stdout"].keys() == {"regex"}
                pattern = props["expect"]["stdout"]["regex"]
            else:
                assert kind == "Run" and "expect" not in props
                pattern = None
            yield args, props.get("env", {}), int(clash), pattern
    assert seen == SCENARIOS.keys()


KEYS = """router.httpPort router.httpsPort router.httpFallbacks router.httpsFallbacks
router.enabled router.portHelper router.bindAddress telemetry.enabled landofileLoad.allowOutsideRoot
userDataRoot userCacheRoot systemPluginRoot userConfRoot logLevel""".split()


def invoke(stage, binary, root, cwd, env, args):
    before = snapshot(root)
    command = stage / "lando"
    (stage / binary).rename(command)
    try:
        status, out, err = run(command, args, cwd, env)
    finally:
        command.rename(stage / binary)
    assert before == snapshot(root), args
    assert CANARY.encode() not in out + err, args
    return status, out, err


def refused(result, root, args):
    code, out, err = result
    assert code == 2 and not err and str(root).encode() not in out, args
    payload = json.loads(out)
    assert payload["error"]["_tag"] == "NativeUnsupportedError", args
    assert payload["ok"] is False and "result" not in payload, args


def guides(stage, source):
    # Keep every hidden check on the actual reference. A refused host-dependent
    # invocation is never credited as an exact guide comparison.
    exact = checks = matched_checks = blocked = 0
    for args, extra, code, pattern in guide_cases(source):
        with fixture_root() as root:
            env = environment(str(root)) | extra
            app = root / "app"
            app.mkdir()
            expected = invoke(stage, "reference", root, app, env, args)
            assert expected[0] == code and not expected[2], args
            if pattern is not None:
                assert re.search(pattern, expected[1].decode()), args
                checks += 1
            actual = invoke(stage, "native", root, app, env, args)
            if args[1] == "describe":
                assert actual == expected, args
                exact += 1
                matched_checks += int(pattern is not None)
            else:
                refused(actual, root, args)
                blocked += 1
    assert (exact, blocked, checks, matched_checks) == (2, 9, 7, 1)
    print("5 guide scenarios, 1 exact (2 invocations, 1 assertion), 4 refused (9 invocations, 6 reference assertions)")


def descriptions(stage, exhaustive):
    with tempfile.TemporaryDirectory(prefix="schema workspace ") as tmp:
        root = Path(tmp)
        env = environment(tmp)
        cwd = root / "nested" / "any project"
        cwd.mkdir(parents=True)
        count = 0

        def compare(args, profile):
            nonlocal count
            expected = invoke(stage, "reference", root, cwd, profile, args)
            actual = invoke(stage, "native", root, cwd, profile, args)
            assert expected[0] == 0 and not expected[2] and expected == actual, args
            assert tmp.encode() not in actual[1], args
            count += 1
            return expected[1]

        # Walk the compiled reference independently of the Blood catalog.
        out = compare(["config", "describe", "-j"], env)
        schema = json.loads(out)["result"]
        assert schema["key"] == "" and len(schema["keys"]) == 32
        assert schema["schema"]["properties"]["defaultSecretStore"] == "[redacted]"
        for command in ("config", "meta:config"):
            compare([command, "describe"], env)
            for fmt in ("text", "table", "json", "yaml"):
                compare([command, "describe", "--format", fmt], env)
                compare([command, "describe", "--format=" + fmt], env)
        compare(["meta:config", "describe", "-j"], env)
        assert count == 20
        keys = [*KEYS, "router"]
        if exhaustive:
            keys = []

            def children(data):
                for child in json.loads(data)["result"].get("keys", []):
                    key = child["key"]
                    assert re.fullmatch(r"[A-Za-z][A-Za-z0-9.-]{0,127}", key)
                    assert key not in keys and len(keys) < 93
                    keys.append(key)

            children(out)
        for key in keys:
            args = ["config", "describe", key]
            data = compare(args + ["--format=json"], env)
            if exhaustive:
                children(data)
            for flags in ([], ["--format=yaml"], ["--format=table"]):
                compare(args + flags, env)
        if exhaustive:
            assert len(keys) == 93 and set(KEYS) <= set(keys)
        for flags in (["-j"], ["--format", "json"], ["--format", "text"], ["--format", "yaml"]):
            compare(["meta:config", "describe", "router.httpsPort", *flags], env)
        conf = root / "conf"
        conf.mkdir()
        for text, extra in [("invalid: [", {}), ("router:\n  httpsPort: 80", {}),
                            ("telemetry:\n  enabled: false", {HTTP: "443", "UNKNOWN": CANARY}),
                            ("userDataRoot: " + CANARY, {HTTPS: "80"})]:
            (conf / "config.yml").write_text(text)
            compare(["config", "describe", "router.httpPort", "--format=json"], env | extra)
            assert compare(["config", "describe", "-j"], env | extra) == out
        assert count == 4 * len(keys) + 8 + 24
        print(f"{count} exact public schema comparisons over {len(keys)} keys and 24 root requests")

        args = ["config", "describe", "telemetry.enabled", "-j"]
        bare = {key: value for key, value in env.items() if not key.startswith("LANDO_")}
        expected = invoke(stage, "reference", root, cwd, env, args)
        assert expected[0] == 0 and expected == invoke(stage, "native", root, cwd, bare, args)
        print("Description with no LANDO_* variables matched isolated schema oracle")

        refusals = [
            "describe " + CANARY, "describe router.", "describe --path=", "describe unknown.key",
            "describe router.httpPort extra", "describe router.httpPort --trust-project",
            "describe router.httpPort --json=key", "describe router.httpPort --jq .",
            "describe router.httpPort --source raw", "describe router.httpPort --format=json",
            "describe router.httpPort." + CANARY, "get userDataRoot", "validate",
            "set userDataRoot " + CANARY, "edit", "--source raw", "",
        ]
        for suffix in refusals:
            args = ["config", *suffix.split(), "--format=json"]
            refused(invoke(stage, "native", root, cwd, env, args), root, args)
        malformed = [[""], [" "], ["--path", "router"], ["--trust-project"], ["--source", "raw"],
                     ["--json=key"], ["--format=json"], ["--jq", "."], ["\t" + CANARY]]
        for tail in malformed:
            args = ["meta:config", "describe", *tail, "--format=json"]
            refused(invoke(stage, "native", root, cwd, env, args), root, args)
        print(f"{len(refusals) + len(malformed)} unsupported or private requests refused")


def empty_roots(stage):
    with fixture_root() as root:
        env = environment(str(root))
        app = root / "app"
        app.mkdir()
        (root / ".lando.stop").touch()
        (app / ".lando.yml").write_text("name: lint-sample\n")
        args = ["app:config:lint", "--format=json"]
        ok = invoke(stage, "native", root, app, env, args)
        assert ok[0] == 0 and ok == invoke(stage, "reference", root, app, env, args)
        for subdirs in [("data",), ("system",), ("data", "system"), ("data", "conf"), ("cache", "system")]:
            for subdir in subdirs:
                (root / subdir).mkdir()
            assert invoke(stage, "reference", root, app, env, args) == ok
            refused(invoke(stage, "native", root, app, env, args), root, args)
            for subdir in subdirs:
                (root / subdir).rmdir()
        print("Lint positive control exact, five empty data/plugin profiles still refused")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--exhaustive", action="store_true", help="walk every reference schema path")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        stage = Path(folder)
        shutil.copy(ROOT / "dist/lando", stage / "native")
        shutil.copy(options.reference, stage / "reference")
        descriptions(stage, options.exhaustive)
        guides(stage, options.source)
        empty_roots(stage)
