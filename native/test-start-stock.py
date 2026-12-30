"""Test the native offline preview with stock upstream planner receipts."""
import argparse
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile

PREVIEW = runpy.run_path(str(Path(__file__).with_name("test-start-preview.py")))
ARGV = PREVIEW["ARGV"]
RECEIPT = Path("data/plugin-state/@lando/provider-podman/applied-plans.json")


def landofile(name, service, major):
    return f"name: {name}\nservices: {{{service}: {{type: node:{major}}}}}\n"


def setup(root, producer, name, service, major, *, foreign=False, control=None):
    source = landofile(name, service, major)
    app, runtime, env = PREVIEW["native_fixture"](root, source)
    (root / "data").mkdir(mode=0o700)
    owner = root / "shared" if foreign else app
    if foreign:
        (owner / ".lando.yml").write_text(source)
    path = root / RECEIPT
    args = [producer, owner, root / "data", name, service, major]
    if control is not None:
        args.append(control)
    result = subprocess.run(args,
                            cwd=owner, env={}, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=30)
    assert (result.returncode, result.stdout, result.stderr) == (0, os.fsencode(path) + b"\n", b""), result
    assert path.stat().st_mode & 0o7777 == 0o600
    frame = json.loads(path.read_bytes())
    stored = frame["data"][name]
    assert frame["version"] == 28 and stored["root"] == str(owner)
    assert set(stored) >= {"router", "networking", "fileSyncPolicy", "stores"}
    assert stored["provider"] == "podman" and "events" not in stored
    assert stored["services"][service]["serviceTypeId"] == f"node:{major}"
    assert sorted(store["kind"] for store in stored["stores"]) == ["cache", "data", "data"]
    if control in ("placed", "other-endpoint", "lock-entry"):
        assert len(stored["engineIdentity"]["fingerprint"]) == 64
        entries = sorted(p.name for p in (path.parent / "locks").iterdir())
        assert entries == (["active-fixture.lock"] if control == "lock-entry" else [])
    return app, runtime, env


def snapshot(root):
    return {p.relative_to(root): (p.lstat().st_mode, p.lstat().st_ino, p.lstat().st_mtime_ns,
                                  PREVIEW["digest"](p) if p.is_file() else None)
            for p in root.rglob("*")}


def invoke(binary, app, env, trace=None):
    args = [binary, *ARGV]
    if trace is not None:
        args = ["/usr/bin/strace", "-f", "-s", "256", "-e",
                "trace=socket,connect,execve,execveat,openat,openat2", "-o", trace, *args]
    result = subprocess.run(args, cwd=app, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=30)
    if trace is not None:
        PREVIEW["assert_isolated"](trace)
    return result.returncode, result.stdout, result.stderr


def upstream(binary, root, app, env):
    env = env | {"CI": "1", "GIT_CEILING_DIRECTORIES": str(root),
                 "LANDO_TEST_PODMAN_SOCKET": str(root / "no-engine.sock"),
                 "LANDO_TEST_DOCKER_SOCKET": f"unix://{root}/no-docker.sock",
                 "DOCKER_HOST": f"unix://{root}/no-docker.sock"}
    return invoke(binary, app, env)


def exact(native, reference, producer):
    fixtures = [("willow-lab", "web", "22", None), ("amber-dock", "front", "24", "placed"),
                ("nine-fold", "api", "26", None)]
    with tempfile.TemporaryDirectory(prefix="lando-stock-trace-", dir="/tmp") as logs:
        trace = Path(logs) / "calls"
        for name, service, major, control in fixtures:
            with tempfile.TemporaryDirectory(prefix="lando-stock-match-", dir="/tmp") as folder:
                root = Path(folder)
                app, _, env = setup(root, producer, name, service, major, control=control)
                before = snapshot(root)
                native_result = invoke(native, app, env, trace)
                assert before == snapshot(root)
                want = upstream(reference, root, app, env)
                assert before == snapshot(root)
                assert native_result == want and want[0] == 0 and not want[2], (name, native_result, want)
                assert trace.read_text().count('"applied-plans.json"') >= 2
                preview = json.loads(want[1])["envelope"]["result"]
                assert preview["runtime"] == "unavailable"
                assert preview["services"] == [{"service": service, "action": "unknown"}]
                assert preview["removed"] == preview["volumesLeftUnused"] == []
                assert os.fsencode(root) not in native_result[1]
    print(f"{len(fixtures)} exact offline previews with stock planner-generated, upstream-written populated v28 receipts (including one cached with placement).")


def refused(native, reference, producer):
    malformed = ("bad-router", "bad-endpoint", "bad-port", "bad-listener")
    written_controls = (*malformed, "other-endpoint", "lock-entry")
    cases = ("foreign-owner", "recorded-only", "changed-type", "shadow-facts", "endpoint-present",
             *written_controls)
    with tempfile.TemporaryDirectory(prefix="lando-stock-refusal-trace-", dir="/tmp") as logs:
        trace = Path(logs) / "calls"
        for label in cases:
            with tempfile.TemporaryDirectory(prefix="lando-stock-refusal-", dir="/tmp") as folder:
                root = Path(folder)
                app, runtime, env = setup(root, producer, "oak-park", "discarded-web", "22",
                                          foreign=label == "foreign-owner",
                                          control=label if label in written_controls else None)
                if label == "recorded-only":
                    (app / ".lando.yml").write_text(landofile("oak-park", "replacement", "22"))
                if label == "changed-type":
                    (app / ".lando.yml").write_text(landofile("oak-park", "discarded-web", "24"))
                if label == "shadow-facts":
                    (app / "node_modules").write_text("ordinary file")
                if label == "endpoint-present":
                    (runtime / "podman/podman.sock").touch()
                before = snapshot(root)
                status, stdout, stderr = invoke(native, app, env, trace)
                assert before == snapshot(root)
                assert status == 2 and not stderr, (label, status, stdout, stderr)
                error = json.loads(stdout)
                assert error["command"] == "cli:native" and error["error"]["_tag"] == "NativeUnsupportedError"
                assert b"discarded-web" not in stdout and os.fsencode(root) not in stdout
                if label == "endpoint-present":
                    assert '"applied-plans.json"' not in trace.read_text()
                if label in malformed:
                    want = upstream(reference, root, app, env)
                    assert want[0] == 1 and not want[2], (label, want)
                    assert json.loads(want[1])["envelope"]["error"]["_tag"] == "ProviderUnavailableError"
                    assert before == snapshot(root)
                if label == "recorded-only":
                    want = upstream(reference, root, app, env)
                    assert want[0] == 0 and not want[2], want
                    preview = json.loads(want[1])["envelope"]["result"]
                    assert preview["removed"] == [{"service": "discarded-web", "observed": False}]
                    assert len(preview["volumesLeftUnused"]) == 2
                    assert before == snapshot(root)
    print(f"{len(cases)} stock-receipt refusals; one pinned upstream removal and two unused volumes verified without disclosing either in native output.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("native", "reference_source", "producer"):
        parser.add_argument(argument, type=Path)
    args = parser.parse_args()
    native, source, producer = [path.resolve(strict=True) for path in
                                (args.native, args.reference_source, args.producer)]
    reference = source / "core/dist/lando"
    digest = PREVIEW["verify"](source, reference)
    exact(native, reference, producer)
    refused(native, reference, producer)
    assert PREVIEW["digest"](reference) == digest
