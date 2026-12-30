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
from check import CANARY, HERE, digest, run, snapshot, verify

ARGV = ["app:start", "--dry-run", "--format=json"]


def case(name, content, environment=None, argv=None):
    return dict(id=name, argv=argv or list(ARGV), landofile=content,
                environment=environment or {}, may_write=[])


def assert_isolated(trace):
    text = trace.read_text()
    assert "connect(" not in text and "socket(" not in text, text[-3000:]
    assert text.count("execve(") == 1 and "execveat(" not in text, text[-3000:]
    assert "O_WRONLY" not in text and "O_RDWR" not in text and "O_CREAT" not in text, text[-3000:]


def native_fixture(root, source, env_updates=None):
    for directory in ("app", "home", "shared", "tmp"):
        (root / directory).mkdir()
    runtime = root / "runtime"
    runtime.mkdir(mode=0o700)
    (runtime / "podman").mkdir(mode=0o700)
    (root / ".lando.stop").touch()
    app = root / "app"
    (app / ".lando.yml").write_text(source)
    env = {
        "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NO_COLOR": "1",
        "HOME": str(root / "home"), "TMPDIR": str(root / "tmp"),
        "XDG_RUNTIME_DIR": str(runtime),
        "LANDO_CONFIG__TELEMETRY__ENABLED": "false", "LANDO_PROVIDER": "podman",
        **{f"LANDO_{key}_ROOT": str(root / location) for key, location in
           (("USER_CACHE", "cache"), ("USER_CONF", "conf"),
            ("USER_DATA", "data"), ("SYSTEM_PLUGIN", "plugins"))},
        **(env_updates or {}),
    }
    return app, runtime, env


def observe_native(wrapper, entry, trace):
    with tempfile.TemporaryDirectory(prefix="lando-start-native-", dir="/tmp") as folder:
        root = Path(folder)
        app, _, env = native_fixture(root, entry["landofile"], entry["environment"])
        before = snapshot(root)
        result = subprocess.run([wrapper, *entry["argv"]], cwd=app, env=env,
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        assert before == snapshot(root), entry["id"]
        assert_isolated(trace)
        calls = trace.read_text()
        if result.returncode == 0:
            assert '"podman.sock"' in calls, calls
        else:
            assert '"podman"' not in calls and '"podman.sock"' not in calls, calls
        assert CANARY not in result.stdout + result.stderr
        return {
            "status": result.returncode,
            "stdout": result.stdout.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode(),
            "stderr": result.stderr.replace(os.fsencode(root), b"<FIXTURE_ROOT>").decode(),
        }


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
            got = observe_native(wrapper, entry, trace)
            assert got == want, (entry["id"], got, want)
    print("6 exact captured refusals, 4 exact static plans, 5 exact admission variants.")
    print("Native plans used the real default endpoint, refusals made no endpoint observation, and no native connection, child command or write occurred.")


def refuse(native):
    simple = "name: sample\nservices: {web: {type: node:22}}\n"
    hazards = [
        ("missing telemetry", simple, {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, ARGV, None),
        ("unknown settings", simple, {"LANDO_ROUTER": "OracleCanaryValue"}, ARGV, None),
        ("raw renderer input", simple, {"LANDO_RENDERER": "OracleCanaryValue"}, ARGV, None),
        ("provider unobserved", simple, {"LANDO_PROVIDER": "docker"}, ARGV, None),
        ("test override with present default", simple, {}, ARGV, "test-override"),
        ("test override with absent default", simple, {}, ARGV, "only-test-override"),
        ("Docker host override", simple, {}, ARGV, "docker-override"),
        ("runtime directory symlink", simple, {}, ARGV, "runtime-link"),
        ("runtime directory insecure", simple, {}, ARGV, "runtime-mode"),
        ("Podman parent missing", simple, {}, ARGV, "podman-missing"),
        ("Podman parent symlink", simple, {}, ARGV, "podman-link"),
        ("endpoint dangling symlink", simple, {}, ARGV, "endpoint-link"),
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
            app, runtime, env = native_fixture(root, source, settings)
            landofile = app / ".lando.yml"
            podman = runtime / "podman"
            if setup == "endpoint":
                (podman / "podman.sock").touch()
            elif setup == "test-override":
                env["LANDO_TEST_PODMAN_SOCKET"] = str(root / "unrelated-absent.sock")
                (podman / "podman.sock").touch()
            elif setup == "only-test-override":
                env["LANDO_TEST_PODMAN_SOCKET"] = str(root / "unrelated-absent.sock")
            elif setup == "docker-override":
                env["DOCKER_HOST"] = "unix://" + str(root / "unrelated-absent.sock")
            elif setup == "runtime-link":
                (root / "linked-runtime").symlink_to(runtime)
                env["XDG_RUNTIME_DIR"] = str(root / "linked-runtime")
            elif setup == "runtime-mode":
                runtime.chmod(0o755)
            elif setup == "podman-missing":
                podman.rmdir()
            elif setup == "podman-link":
                podman.rmdir()
                podman.symlink_to(root / "shared")
            elif setup == "endpoint-link":
                (podman / "podman.sock").symlink_to(root / "outside")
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
                (root / "shared").rmdir()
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

def changed_source(native):
    # The interposer changes only this fixture immediately after planning has
    # sampled its canonical YAML and asks for the configured provider.
    helper = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
char *getenv(const char *key) {
    static char *(*next)(const char *);
    static int fired;
    if (!next) next = dlsym(RTLD_NEXT, "getenv");
    char *value = next(key);
    if (value && !fired && strcmp(key, "LANDO_PROVIDER") == 0) {
        fired = 1;
        const char yaml[] = "name: changed\nservices: {web: {type: node:22}}\n";
        int fd = open(".lando.yml", O_WRONLY | O_TRUNC | O_NOFOLLOW);
        if (fd < 0 || write(fd, yaml, sizeof(yaml) - 1) != sizeof(yaml) - 1 || close(fd)) _exit(90);
    }
    return value;
}
"""
    with tempfile.TemporaryDirectory(prefix="lando-start-change-", dir="/tmp") as folder:
        temp = Path(folder)
        hook = temp / "interposer.so"
        subprocess.run(["cc", "-shared", "-fPIC", "-Wall", "-Wextra", "-Werror",
                        "-x", "c", "-", "-o", hook, "-ldl"], input=helper.encode(), check=True)
        root = temp / "fixture"
        root.mkdir()
        original = "name: sample\nservices: {web: {type: node:22}}\n"
        app, _, env = native_fixture(root, original)
        before = snapshot(root)
        result = subprocess.run([native, *ARGV], cwd=app, env=env | {"LD_PRELOAD": str(hook)},
                                stdin=subprocess.DEVNULL, capture_output=True, timeout=15)
        assert (app / ".lando.yml").read_text() == original.replace("sample", "changed")
        assert result.returncode == 2 and not result.stderr, result
        assert json.loads(result.stdout)["error"]["_tag"] == "NativeUnsupportedError", result
        before[Path("app/.lando.yml")] = snapshot(root)[Path("app/.lando.yml")]
        assert snapshot(root) == before
    print("Deterministic post-capture source change refused. Only the interposer changed the synthetic source.")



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
    changed_source(native)
    assert digest(reference) == before
