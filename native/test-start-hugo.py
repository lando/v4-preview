"""Compare selected stock Hugo web previews against the pinned upstream CLI."""
import argparse
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile

SUPPORT = runpy.run_path(str(Path(__file__).with_name("test-start-preview.py")))
START = ["app:start", "--dry-run", "--format=json"]
SELECTED = START + ["--service=web"]


def invoke(cli, app, env, args, trace=None):
    command = [cli, *args]
    if trace is not None:
        command = ["/usr/bin/strace", "-f", "-s", "192", "-e",
                   "trace=socket,connect,execve,execveat,openat,openat2",
                   "-o", trace, *command]
    p = subprocess.run(command, cwd=app, env=env, stdin=subprocess.DEVNULL,
                       capture_output=True, timeout=30)
    if trace is not None:
        SUPPORT["assert_isolated"](trace)
    return p.returncode, p.stdout, p.stderr


def init(cli, app, env, name):
    args = ["init", ".", "--recipe=hugo", f"--name={name}", "--yes", "--format=json"]
    status, out, err = invoke(cli, app, env, args)
    assert status == 0 and not err and json.loads(out)["ok"], (status, out, err)
    return (app / ".lando.yml").read_bytes()


def init_environment(root, env):
    return env | {key: str(root / ("init-" + Path(env[key]).name))
                  for key in ("LANDO_USER_DATA_ROOT", "LANDO_USER_CACHE_ROOT",
                              "LANDO_USER_CONF_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT")}


def fixture(root, name="app"):
    app, runtime, env = SUPPORT["native_fixture"](root, "")
    (app / ".lando.yml").unlink()
    if name != "app":
        app.rename(root / name)
        app = root / name
    oracle_env = env | {
        "CI": "1", "GIT_CEILING_DIRECTORIES": str(root),
        "LANDO_TEST_PODMAN_SOCKET": str(root / "no-engine.sock"),
        "LANDO_TEST_DOCKER_SOCKET": f"unix://{root}/no-docker.sock",
        "DOCKER_HOST": f"unix://{root}/no-docker.sock",
    }
    return app, runtime, env, oracle_env


def snapshot(root):
    return {
        p.relative_to(root): (p.lstat().st_ino, p.lstat().st_mtime_ns, p.lstat().st_mode,
                              os.readlink(p) if p.is_symlink()
                              else SUPPORT["digest"](p) if p.is_file() else None)
        for p in root.rglob("*")
    }


def compare(native, reference, trace):
    cases = [("stock-web", SELECTED), ("pine-yard", [*START, "--service", "web"]),
             ("hugo-kit", ["start", "--service=web", "--dry-run", "--format=json"]),
             ("empty-state", SELECTED)]
    for name, args in cases:
        for writer in (native, reference):
            with tempfile.TemporaryDirectory(prefix="lando-hugo-web-", dir="/tmp") as folder:
                root = Path(folder)
                app, _, env, test_env = fixture(root, name)
                if writer == native:
                    app.rmdir()
                    assert invoke(native, root, env,
                                  ["create", "hugo", name, "--yes", "--format=json"])[0] == 0
                init(writer, app, env if writer == native else init_environment(root, test_env), name)
                if name == "empty-state":
                    record = root / "data/plugin-state/@lando/provider-podman/applied-plans.json"
                    record.parent.mkdir(parents=True)
                    record.write_bytes(b'{"version":28,"data":{}}')
                    record.chmod(0o600)
                before = snapshot(root)
                got = invoke(native, app, env, args, trace)
                want = invoke(reference, app, test_env, args)
                assert snapshot(root) == before
                assert got == want and want[0] == 0 and not want[2], (name, writer, args, got, want)
                result = json.loads(got[1])["envelope"]["result"]
                assert result["runtime"] == "unavailable"
                assert result["services"] == [{"service": "web", "action": "unknown"}]
                for key in ("imageBuilds", "removed", "volumesLeftUnused", "secrets"):
                    assert result[key] == []
                assert os.fsencode(root) not in got[1]
    print(f"{2 * len(cases)} exact compiled start comparisons across native and TypeScript initialized Hugo projects.")


def populated(native, reference, writer, trace):
    with tempfile.TemporaryDirectory(prefix="lando-hugo-record-", dir="/tmp") as folder:
        root = Path(folder)
        app, _, env, test_env = fixture(root)
        init(reference, app, init_environment(root, test_env), "stock-site")
        data = root / "data"
        data.mkdir(mode=0o700)
        args = [writer, app, data, "stock-site", "web", "hugo"]
        created = subprocess.run(args, cwd=app, env={}, stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=30)
        receipt = data / "plugin-state/@lando/provider-podman/applied-plans.json"
        assert (created.returncode, created.stdout, created.stderr) == (0, os.fsencode(receipt) + b"\n", b"")
        applied = json.loads(receipt.read_bytes())
        record = applied["data"]["stock-site"]
        assert applied["version"] == 28 and record["root"] == str(app)
        assert record["services"]["web"]["type"] == "static:nginx" and record["provider"] == "podman"
        assert "events" not in record and "engineIdentity" not in record
        before = snapshot(root)
        got = invoke(native, app, env, SELECTED, trace)
        want = invoke(reference, app, test_env, SELECTED)
        assert got[0] == 2 and not got[2]
        assert json.loads(got[1])["error"]["_tag"] == "NativeUnsupportedError"
        assert want[0] == 0 and not want[2]
        result = json.loads(want[1])["envelope"]["result"]
        assert result["runtime"] == "unavailable" and result["services"] == [{"service": "web", "action": "unknown"}]
        assert result["removed"] == []
        assert snapshot(root) == before
    print("One authentic populated Hugo receipt: upstream scoped web preview succeeded; native refused without reporting receipt data.")


def refuse(native, reference, trace):
    labels = ("whole-app", "builder", "duplicate-selection", "live", "legacy-recipe",
              "producer-edit", "builder-edit", "web-edit", "local-layer",
              "env-marker", "endpoint", "override", "truncated", "ambiguous-name", "node-selected")
    for label in labels:
        with tempfile.TemporaryDirectory(prefix="lando-hugo-denial-", dir="/tmp") as folder:
            root = Path(folder)
            app, runtime, env, test_env = fixture(root)
            source = init(reference, app, init_environment(root, test_env), "stock-site")
            args = SELECTED
            path = app / ".lando.yml"
            if label == "whole-app":
                args = START
            elif label == "builder":
                args = START + ["--service=builder"]
            elif label == "duplicate-selection":
                args = SELECTED + ["--service=web"]
            elif label == "live":
                args = ["app:start", "--format=json", "--service=web"]
            elif label == "legacy-recipe":
                path.write_text("name: stock-site\nrecipe: hugo\n")
            elif label == "truncated":
                path.write_bytes(source[:source.index(b"name: stock-site") + len(b"name: ")])
            elif label == "ambiguous-name":
                path.write_bytes(source.replace(b"name: stock-site\n", b"name: on\n"))
            elif label == "node-selected":
                path.write_text("name: node-site\nservices: {web: {type: node:22}}\n")
            elif label == "producer-edit":
                path.write_bytes(source.replace(b"contentDigest: sha256:", b"contentDigest: sha256:0"))
            elif label == "builder-edit":
                path.write_bytes(source.replace(b"hugo server ", b"OracleCanaryValue "))
            elif label == "web-edit":
                path.write_bytes(source.replace(b"webroot: public", b"webroot: private"))
            elif label == "local-layer":
                (app / ".lando.local.yml").write_text("name: alternate\n")
            elif label == "env-marker":
                (app / ".env.local").write_text("SECRET=OracleCanaryValue\n")
            elif label == "endpoint":
                (runtime / "podman/podman.sock").touch()
            elif label == "override":
                env["CONTAINER_HOST"] = "unix:///tmp/forbidden-alternate.sock"
            before = snapshot(root)
            status, out, err = invoke(native, app, env, args, trace)
            assert status == 2 and not err and snapshot(root) == before, (label, status, out, err)
            assert json.loads(out)["error"]["_tag"] == "NativeUnsupportedError", (label, out)
            assert b"OracleCanaryValue" not in out
    print(f"{len(labels)} bounded stock Hugo preview refusals. No native connections, child launches or writes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("reference_source", type=Path)
    parser.add_argument("writer", type=Path)
    args = parser.parse_args()
    native = args.native.resolve(strict=True)
    source = args.reference_source.resolve(strict=True)
    reference = source / "core/dist/lando"
    digest = SUPPORT["verify"](source, reference)
    with tempfile.TemporaryDirectory(prefix="lando-hugo-trace-", dir="/tmp") as folder:
        trace = Path(folder) / "trace"
        compare(native, reference, trace)
        refuse(native, reference, trace)
        populated(native, reference, args.writer.resolve(strict=True), trace)
    assert SUPPORT["digest"](reference) == digest
