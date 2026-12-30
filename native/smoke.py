"""Exercise the installed executable, away from its source and compiler."""
import argparse
import difflib
import hashlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent


def run(binary, args, cwd, env):
    p = subprocess.run([binary, *args], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                       timeout=20, capture_output=True)
    return p.returncode, p.stdout, p.stderr


def invoke(binary, args, overrides=None):
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        return run(binary, args, tmp, environment(tmp) | (overrides or {}))


def compare(binary, reference):
    cases = [
        "", "--help", "-h", "help", "help --all", "--color=always --help",
        "version", "meta:version", "-V", "-v", "--version", "version --",
        "version --help", "meta:version -h", "help version", "--version --format=json",
        "version --format yaml", "version --format table", "version --format ndjson",
        "-j version", "version --json", "version --json=core", "version --json=platform,core",
        "version --json=foo", "version --renderer json", "version --color never",
        "version --json=core,core", "version --json=core,unknown", "version --format=yaml --json=core",
        "version --format=yaml --json", "version --format=text --json=core", "version --json=foo.bar",
        "version --format=yaml --json=foo", "version -abc --format yaml", "--help --version", "--version --help",
        "version --format=text --json", "help -v", "help --version -j", "help info --version",
        "plugin -h", "app --help", "--help app", "--version start", "version extra", "version --bad", "version --format json --bad",
        "version --format json extra", "version --color bad", "version --format json --color bad",
        "version --renderer bad", "version --log-level bad", "version --format",
        "--format bad --version", "--bad", "no-such-xyz", "--format json no-such-xyz",
    ]
    topics = "app apps meta plugin global recipes scratch agent snapshots sources storage templates"
    cases.extend("help " + topic for topic in topics.split())
    cases.extend([
        "help --help", "start -h", "app:start -h", "templates -h", "scratch -h", "recipes -h",
        "-- --format=json", "-- --version", "version --format=table --json", "version --format=table -j",
        "completion bogus --json", "completion bash extra --json", "completion --bad --json",
        "completion bogus --format=yaml", "completion --format=yaml", "completion bash --json=core",
        "completion bash --json=core --format=yaml", "completion bash --json=core --format=text",
        "completion bogus --json=core", "completion --format=table --json",
        "completion -h", "help completion", "meta:completion --help", "completion --version",
        "start --version", "app:start --version", "completion bash -v", "completion --format=json --version",
        "completion -- bash", "completion --json", "completion bash --format=json", "completion bash --format=yaml",
        "completion bash --format=table", "completion bash --format=ndjson", "completion --bad",
        "completion bogus", "completion bogus -j", "completion -j", "completion bash extra -j",
        "version --color=bad --renderer=bad --log-level=bad", "version --format=bad --color=bad",
        "version --renderer=json --renderer plain", "version --renderer plain --renderer=json",
        "version --renderer=json --color=bad", "version --color=bad --format=yaml",
        "version --log-level=debug --log-level=warn", "version --debug --renderer=plain",
        "--color=always help app", "--color=always version --help", "--color=always help version",
        "--color=always --color never --help", "--color=never --color always --help",
        "--renderer=plain --color=always --help", "help --all --color=always", "--color=always version --bad",
    ])
    cases.extend(["startt", "startt --format=json", "startt --format=yaml", "strat -j",
                  "recipes", "recipes --format=json", "recipes --format=yaml", "recipes --json"])
    for item in json.loads((ROOT / "template_metadata.json").read_text()):
        name = item["template"]["id"]
        cases.extend([f"templates:describe {name}", f"templates:describe {name} --format=json"])
    fields = "id,title,description,version,source,tags,prompts,files"
    for item in json.loads((ROOT / "recipe_catalog.json").read_text()):
        cases.append(f"recipes:describe {item['id']} --json={fields}")
    catalog = json.loads((ROOT / "catalog.json").read_text())
    plugins = {row[0] for row in catalog["commands"]} - catalog["builtins"].keys()
    assert len(plugins) == 15
    cases.extend(["db:reset --version", "help version --format=json", "help meta:version --format=json",
                  "version --help --format=json", "meta:version -h -j", "help version --format=yaml",
                  "help version --json", "help version --json=target", "help version --format=ndjson",
                  "help version --format=table",
                  "version --help --format=table", "version --help --format=ndjson"])
    for name in sorted(plugins):
        cases.extend([f"help {name}", f"{name} -h", f"{name} --help", f"{name} --json"])
    probes = [(case.split(), {}) for case in cases]
    for flag, value in [("--renderer", "plain"), ("--color", "never"), ("--log-level", "warn")]:
        env = {"LANDO_" + flag[2:].upper().replace("-", "_"): "bad"}
        for tail in [[flag], [flag + "="], [flag, ""], [flag, "bad", flag, value], [flag, value, flag, "bad"]]:
            probes.append((["version", *tail], {}))
        for args in [["version"], ["version", "-j"], ["version", flag, value]]:
            probes.append((args, env))
    probes.append((["version"], {"LANDO_RENDERER": "json"}))
    for env in [
        {"LANDO_COLOR": "always"}, {"LANDO_COLOR": "bad"}, {"LANDO_LOG_LEVEL": "debug"},
        {"NO_COLOR": "", "FORCE_COLOR": "1"}, {"NO_COLOR": "", "CLICOLOR_FORCE": "1"},
        {"NO_COLOR": "", "FORCE_COLOR": "1", "TERM": "dumb"},
    ]:
        probes.append((["--help"], env))
    probes.append((["completion"], {"SHELL": "/usr/bin/BASH.exe"}))
    failures = []
    for args, env in probes:
        case = f"{args} {env}"
        expected = invoke(reference, args, env)
        actual = invoke(binary, args, env)
        if expected != actual:
            failures.append(case)
            print(f"{case!r} expected exit {expected[0]}, got {actual[0]}")
            for a, b in zip(expected[1:], actual[1:]):
                print("".join(difflib.unified_diff(a.decode().splitlines(True),
                                                   b.decode().splitlines(True)))[:800])
    print(f"{len(probes) - len(failures)}/{len(probes)} reference comparisons passed")
    if failures:
        raise SystemExit(f"Failed comparisons: {failures}")


def completion(binary, reference, stamp):
    with tempfile.TemporaryDirectory(prefix="lando completion ", dir="/tmp") as tmp:
        root = Path(tmp)
        env = environment(tmp)
        (root / ".lando.stop").touch()
        app = root / "tab demo"
        nested = app / "sub dir"
        nested.mkdir(parents=True)
        (app / ".lando.yml").write_text(
            "name: tab-demo\nservices:\n  web:\n    type: node:22\n"
            "tooling:\n  lint:\n    service: web\n    cmd: echo lint\n"
        )

        def snapshot():
            state = {}
            for p in root.rglob("*"):
                if p.is_symlink():
                    raise SystemExit("Unexpected symlink in completion fixture")
                stat = p.stat()
                state[p] = (stat.st_ino, stat.st_mtime_ns, stat.st_mode, p.read_bytes() if p.is_file() else None)
            return state

        count = 0

        def probe(cwd, *args, compare=True):
            nonlocal count
            before = snapshot()
            actual = run(binary, args, cwd, env)
            if snapshot() != before:
                raise SystemExit(f"Native completion modified fixture for {args}")
            if reference and compare:
                expected = run(reference, args, cwd, env)
                if actual != expected:
                    raise SystemExit(f"Completion differs for {args}: expected {str(expected)[:200]}, got {str(actual)[:200]}")
                if snapshot() != before:
                    raise SystemExit(f"Reference completion modified fixture for {args}")
                count += 1
            return actual

        def tab(cwd, *words, shell="bash", compare=True):
            return probe(cwd, "__internal:complete", "1", shell, str(len(words)), "lando", *words, compare=compare)

        for shell in ["bash", "fish", "zsh", "powershell", "pwsh"]:
            status, script, err = probe(root, "completion", shell)
            if status or err or b"__internal:complete" not in script:
                raise SystemExit(f"Invalid {shell} completion script")
            tab(root, "hel", shell=shell)
        if tab(root, "star") != (0, b"lando-completion 1 none\nstart\tStart the current Lando app.\n", b""):
            raise SystemExit("Missing bash start completion")
        for args in [("2",), ("1", "bash", "01", "lando"), ("1", "bash", "2", "lando")]:
            if probe(root, "__internal:complete", *args)[0] != 1:
                raise SystemExit(f"Accepted invalid completion request {args}")
        tab(root, "unknown", "")
        tab(nested, "unknown", "")
        tab(nested, "start", "--format=")
        tab(nested, "exec", "")
        empty = (0, b"lando-completion 1 none\n", b"")
        if tab(nested, "lint") != empty:
            raise SystemExit("Offered an unindexed task")

        # Even a self-consistent static-2 cache cannot supply the host's
        # installation observation or grant permission to dispatch.
        def digest(text):
            return hashlib.sha256(text.encode()).hexdigest()

        index = root / "cache" / "apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
        index.parent.mkdir(parents=True)
        manifest = {
            "name": "tab-demo", "services": ["web"], "tasks": [],
            "aliases": {"enabled": True, "excludes": [], "custom": [{"name": "cacheprobe", "id": "meta:version"}]},
            "dependencies": {
                "files": [".lando/scripts", ".lando/plugins", "package.json", ".yarnrc.yml"],
                "environment": [], "profile": "static-2",
            },
        }
        record = dict(version=stamp, root=str(app), observed="obsolete", proof="invalid", manifest=manifest)
        index.write_text(json.dumps(record))
        if tab(nested, "cacheprobe") != empty:
            raise SystemExit("Offered alias from a corrupt index")
        record["proof"] = digest(stamp + "\0obsolete\0" + json.dumps(manifest, separators=(",", ":")))
        index.write_text(json.dumps(record))
        tab(nested, "unknown", "")
        tab(nested, "exec", "")
        if tab(nested, "cacheprobe", compare=False) != empty:
            raise SystemExit("Offered cached alias without a host observation")
        observation = json.dumps({"names": list(env), "system": env["LANDO_SYSTEM_PLUGIN_ROOT"], "complete": True})
        for args in [("refresh-static",), (observation, "refresh-static"), ("__internal:refresh-static",)]:
            if probe(nested, *args, compare=False)[0] != 2:
                raise SystemExit("Exposed discovery refresh or fixture entry")
        code, out, err = probe(nested, "cacheprobe", compare=False)
        if code != 2 or out or b"UnknownCommandError" not in err:
            raise SystemExit("Cached alias changed command dispatch")
        print(f"Completion smoke passed ({count} reference comparisons)")


def fold(binary):
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = Path(tmp, "PRIVATE-app")
        root.mkdir()
        env = environment(tmp)

        def snapshot():
            return {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in root.iterdir()}

        def probe(*args, status=0):
            before = snapshot()
            code, out, err = run(binary, ["experimental:config:fold", *args], tmp, env)
            if code != status or b"PRIVATE" in out + err or before != snapshot():
                raise SystemExit("Config fold status, redaction or read-only invariant failed")
            if "-j" in args:
                body = json.loads(out)
                if err or body["ok"] != (status == 0):
                    raise SystemExit("Invalid config fold envelope")
                return body.get("result")
            if not (err if status else out):
                raise SystemExit("Missing config diagnostic")

        base = root / ".lando.yml"
        base.write_text("name: PRIVATEapp\nservices:\n  PRIVATEweb:\n    type: PRIVATEtype\n")
        (root / ".lando.local.yml").write_text("services:\n  PRIVATEdb:\n    type: PRIVATEdb\n")
        probe(root)
        for count, flags in [(2, []), (1, ["--no-local-overrides"])]:
            result = probe("-j", root, *flags)
            if result["sections"][0]["count"] != count or result["schemaValidated"] or not result["diagnosticOnly"]:
                raise SystemExit("Incorrect diagnostic mode or layer count")
        probe("-j", root, "--PRIVATEbad", status=2)
        probe("-j", root / "PRIVATEmissing", status=2)
        base.write_text("services:\n  PRIVATEweb:\n    environment: [PRIVATEinvalid]\n")
        probe("-j", root, status=2)
        base.write_text("PRIVATEbad: [")
        probe(root, status=2)
        (root / ".lando.ts").write_text('throw Error("PRIVATEerror")')
        probe("-j", root, status=2)
        print("8 read-only config fold cases passed")


def broken_pipe(binary):
    # Close the reader before spawning, so even single-line writes hit EPIPE.
    for args, stream in [(["--help"], "stdout"), (["version"], "stdout"),
                         (["version", "--bad"], "stderr"), (["version", "--bad", "-j"], "stdout")]:
        for restore in (True, False):
            read, write = os.pipe()
            os.close(read)
            with os.fdopen(write, "wb") as pipe, tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                streams = {"stdout": subprocess.PIPE, "stderr": subprocess.PIPE, stream: pipe}
                result = subprocess.run([binary, *args], cwd=tmp, env=environment(tmp),
                                        stdin=subprocess.DEVNULL, restore_signals=restore, timeout=20, **streams)
            # A default SIGPIPE disposition may terminate the process directly.
            allowed = (141, -signal.SIGPIPE) if restore else (141,)
            if result.returncode not in allowed or result.stdout or result.stderr:
                raise SystemExit(f"Broken {stream} {args}, restore_signals={restore}: exit {result.returncode}")


def redaction(binary):
    marker = "synthetic-private-value"
    for args in [
        [f"https://user:{marker}@example.invalid"], ["version", f"token={marker}"],
        ["version", f"--token={marker}"], ["version", "--color", f"token={marker}"],
        ["version", f"--renderer=token={marker}", "-j"], ["version", "--format", "yaml", f"bad\n{marker}"],
        ["version", f"\x1b[31m{marker}"],
    ]:
        code, out, err = invoke(binary, args)
        if code != 2 or not (out or err) or marker.encode() in out + err or b"\x1b" in out + err:
            raise SystemExit(f"Unsafe or missing diagnostic for {args[0]!r}")


def smoke(binary, stamp):
    for command in ["--version", "-V", "-v", "version", "meta:version"]:
        if invoke(binary, [command]) != (0, (stamp + "\n").encode(), b""):
            raise SystemExit(f"Unexpected output from {command}")
    code, out, err = invoke(binary, ["--help"])
    if code or err or not out.startswith(f"Lando  {stamp}  linux-x64\n".encode()) or b"COMMON\n" not in out:
        raise SystemExit("Root help failed")
    code, out, err = invoke(binary, ["version", "--json=core"])
    if code or err or json.loads(out) != dict(apiVersion="v4", command="meta:version", ok=True,
                                             result={"core": stamp}, warnings=[], deprecations=[]):
        raise SystemExit("Version projection failed")
    code, out, err = invoke(binary, ["version", "--bad"])
    if code != 2 or out or b"UnknownCliFlagError" not in err:
        raise SystemExit("Invalid flag accepted or misreported")
    for args, want, text in [(["db:reset"], 1, b"LandofileNotFoundError"), (["db:reset", "-j"], 1, b"LandofileNotFoundError"),
                             (["global:list"], 0, b"")]:
        code, out, err = invoke(binary, args)
        if code != want or text not in out + err:
            raise SystemExit(f"Unexpected result outside a project: {args} exited {code}")
    for args in [["db:import", "--yes"], ["schedule:run", "--help", "extra"], ["__internal:sdk"],
                 ["templates:describe", "./untrusted"], ["templates:describe", "https://example.invalid"],
                 ["templates:describe", "rails", "--yes"], ["recipes:describe", "node-ts"],
                 ["recipes:describe", "hugo", "--json=readiness"], ["apps:create", "rails"]]:
        if invoke(binary, args)[0] != 2:
            raise SystemExit(f"Expected unsupported metadata or action refusal: {args}")
    for args in [["help", "db:reset"], ["db:reset", "--help"]]:
        code, out, err = invoke(binary, args, {"LANDO_RENDERER": "json"})
        if code != 0 or err:
            raise SystemExit(f"Expected structured help success: {args}")
        page = json.loads(out)
        target = page["result"]["target"]
        if (page["command"] != "cli:help" or page["ok"] is not True or
                target["canonicalId"] != "db:reset" or target["plugin"] != "@lando/sql" or
                target["provenance"] != "bundled" or target["implementation"] != "discovered"):
            raise SystemExit(f"Expected discovered bundled db:reset help: {args}")
    fold(binary)
    redaction(binary)
    broken_pipe(binary)
    print("Relocated executable smoke passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        install = shutil.copytree(ROOT / "dist", Path(tmp) / "install")
        stamp = os.environ.get("LANDO_CORE_VERSION", "4.0.0-dev+native")
        smoke(install / "lando", stamp)
        reference = options.baseline.resolve(strict=True) if options.baseline else None
        completion(install / "lando", reference, stamp)
        if reference:
            compare(install / "lando", reference)
