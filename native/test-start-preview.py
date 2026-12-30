"""Compare the compiled JSON dry-run branch with the pinned upstream CLI."""
import argparse
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).parent / "acceptance" / "upstream-ts"))
from check import HERE, digest, run, verify

ARGV = ["app:start", "--dry-run", "--format=json"]


def case(name, content, environment=None, argv=None):
    return dict(id=name, argv=argv or list(ARGV), landofile=content,
                environment=environment or {}, may_write=[])


def assert_isolated(trace):
    text = trace.read_text()
    assert "connect(" not in text and "socket(" not in text, text[-3000:]
    assert text.count("execve(") == 1 and "execveat(" not in text, text[-3000:]
    assert "O_WRONLY" not in text and "O_RDWR" not in text and "O_CREAT" not in text, text[-3000:]


def compare(native, reference):
    cases = [c for c in json.loads((HERE / "cases.json").read_text()) if c["argv"] == ARGV]
    expected = json.loads((HERE / "expected.json").read_text())
    assert len(cases) == 6
    present_abstain = 'name: amber\nservices: {site: {type: node:24, environment: {VALUE: "{{env.EXAMPLE_COUNT}}"}}}\n'
    variations = [
        case("one", "name: amber\nservices: {site: {type: node:22}}\n"),
        case("two", "name: fern\nservices:\n  zeta: {type: node:24, depends_on: [first]}\n  first: {type: node:22}\n"),
        case("literal", "name: ember\nservices: {frontend: {type: node:26, environment: {APP_ENV: development}}}\n",
             argv=["start", "--dry-run", "--format=json"]),
        case("three", "name: cedar\nservices:\n  api: {type: node:22}\n  assets: {type: node:24}\n  website: {type: node:26}\n"),
        case("unbound", present_abstain),
        case("empty-present", present_abstain, {"EXAMPLE_COUNT": ""}),
        case("secret-unset", "name: fern\nservices: {api: {type: node:24, environment: {VALUE: '${secret:EXAMPLE}'}}}\n"),
        case("sibling-with-spaces", "name: ash\nservices: {ui: {type: node:22, volumes: ['../shared:/mnt/team files:ro']}}\n"),
        case("sibling-rw", "name: fern\nservices: {api: {type: node:24, volumes: ['../shared:/mnt/work:rw']}}\n"),
    ]
    with tempfile.TemporaryDirectory(prefix="lando-start-trace-", dir="/tmp") as directory:
        scope = Path(directory)
        trace = scope / "calls.log"
        wrapper = scope / "traced"
        command = ["/usr/bin/strace", "-f", "-s", "128", "-e",
                   "trace=socket,connect,execve,execveat,openat,openat2", "-o", str(trace), str(native)]
        wrapper.write_text('#!/bin/sh\nexec ' + shlex.join(command) + ' "$@"\n')
        wrapper.chmod(0o700)
        for entry in cases + variations:
            want = run(reference, entry)
            if entry in cases:
                assert want == expected[entry["id"]], (entry["id"], want)
                assert want["status"] == 1
            else:
                assert want["status"] == (0 if entry["id"] in {"one", "two", "literal", "three"} else 1)
            got = run(wrapper, entry)
            assert got == want, (entry["id"], got, want)
            assert_isolated(trace)
    print("6 exact captured refusals, 4 exact static plans, 5 exact admission variants. No native connections, child commands or writes.")


def refuse(native):
    simple = "name: sample\nservices: {web: {type: node:22}}\n"
    hazards = [
        ("missing telemetry", simple, {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, ARGV, None),
        ("unknown settings", simple, {"LANDO_ROUTER": "OracleCanaryValue"}, ARGV, None),
        ("raw renderer input", simple, {"LANDO_RENDERER": "OracleCanaryValue"}, ARGV, None),
        ("provider unobserved", simple, {"LANDO_PROVIDER": "docker"}, ARGV, None),
        ("unknown endpoint", simple, {"LANDO_TEST_PODMAN_SOCKET": "/etc/hostname"}, ARGV, None),
        ("endpoint exists", simple, {}, ARGV, "endpoint"),
        ("state exists", simple, {}, ARGV, "state"),
        ("dotenv marker", simple, {}, ARGV, "dotenv"),
        ("hidden source", simple, {}, ARGV, "layer"),
        ("source symlink", simple, {}, ARGV, "source-link"),
        ("bind symlink", "name: sample\nservices: {web: {type: node:22, volumes: ['../shared:/mnt/work:ro']}}\n", {}, ARGV, "bind-link"),
        ("bind not demonstrably outside", "name: sample\nservices: {web: {type: node:22, volumes: ['../app:/mnt/work:ro']}}\n", {}, ARGV, None),
        ("complex expression", 'name: sample\nservices: {web: {type: node:22, environment: {VALUE: "{{ default(env.CANARY, \'OracleCanaryValue\') }}"}}}\n', {}, ARGV, None),
        ("multiple exposures", 'name: sample\nservices: {web: {type: node:22, environment: {VALUE: "{{env.A}}", OTHER: "{{env.B}}"}}}\n', {}, ARGV, None),
        ("bad dependency graph", "name: sample\nservices: {web: {type: node:22, depends_on: [web]}}\n", {}, ARGV, None),
        ("live start", simple, {}, ["app:start", "--format=json"], None),
        ("trust flag", simple, {}, [*ARGV, "--trust-project"], None),
    ]
    for label, source, settings, argv, setup in hazards:
        with tempfile.TemporaryDirectory(prefix="lando-start-refuse-", dir="/tmp") as folder:
            root = Path(folder)
            app = root / "app"
            app.mkdir()
            (root / ".lando.stop").touch()
            landofile = app / ".lando.yml"
            landofile.write_text(source)
            env = {
                "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NO_COLOR": "1",
                "LANDO_CONFIG__TELEMETRY__ENABLED": "false", "LANDO_PROVIDER": "podman",
                "LANDO_TEST_PODMAN_SOCKET": str(root / "missing.sock"),
                **{f"LANDO_{key}_ROOT": str(root / location) for key, location in
                   (("USER_CACHE", "cache"), ("USER_CONF", "conf"),
                    ("USER_DATA", "data"), ("SYSTEM_PLUGIN", "plugins"))},
                **settings,
            }
            if setup == "endpoint":
                (root / "missing.sock").touch()
            elif setup == "state":
                (root / "data").mkdir()
            elif setup == "dotenv":
                (app / ".env").write_text("CANARY=OracleCanaryValue")
            elif setup == "layer":
                (app / ".lando.local.yml").write_text("name: OracleCanaryValue")
            elif setup == "source-link":
                landofile.rename(root / "other")
                landofile.symlink_to(root / "other")
            elif setup == "bind-link":
                (root / "shared").symlink_to(app)
            def state():
                return {p.relative_to(root): (p.lstat().st_mode, os.readlink(p) if p.is_symlink()
                                              else digest(p) if p.is_file() else None)
                        for p in root.rglob("*")}
            before = state()
            with tempfile.TemporaryDirectory(prefix="lando-start-trace-", dir="/tmp") as traces:
                trace = Path(traces) / "calls.log"
                result = subprocess.run(["/usr/bin/strace", "-f", "-s", "128", "-e",
                    "trace=socket,connect,execve,execveat,openat,openat2", "-o", trace, native, *argv],
                    cwd=app, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
                assert_isolated(trace)
                if label in {"missing telemetry", "unknown settings", "raw renderer input"}:
                    assert ".lando.yml" not in trace.read_text()
            assert state() == before, label
            assert result.returncode == 2, (label, result)
            assert "OracleCanaryValue" not in (result.stdout + result.stderr).decode(), label
            assert json.loads(result.stdout)["error"]["_tag"] == "NativeUnsupportedError", label
    print(f"{len(hazards)} unsupported profiles refused without connections, child commands or writes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    native = args.native.resolve(strict=True)
    source = args.source.resolve(strict=True)
    reference = source / "core/dist/lando"
    before = verify(source, reference)
    compare(native, reference)
    refuse(native)
    assert digest(reference) == before
