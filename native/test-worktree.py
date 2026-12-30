"""Compiled native worktree checks. The upstream fixture and capture are unchanged."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).parent / "acceptance" / "upstream-ts"))
from check import HERE, digest
from worktree import exercise

CREATE = ("app:worktree:create", "feature")
LIST = ("app:worktree:list",)


def oracle(binary):
    expected = json.loads((HERE / "worktree-expected.json").read_text())
    actual = exercise(binary)
    assert actual.keys() == expected.keys()
    for key in ("create", "list", "list_from_feature", "duplicate"):
        assert actual[key] == expected[key], key
    assert expected["state"].pop("lando_state_paths") == {"data": ["in-use.lck", "operation-locks"]}
    assert actual["state"].pop("lando_state_paths") == {}
    assert actual["state"] == expected["state"]
    print("4 exact compiled observations, matching Git and override state, zero native Lando state writes")


def fixture(root):
    source = root / "sample"
    source.mkdir()
    env = {
        "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "NO_COLOR": "1",
        "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_ALLOW_PROTOCOL": "", "GIT_TERMINAL_PROMPT": "0",
        "LANDO_USER_DATA_ROOT": str(root / "data"), "LANDO_USER_CONF_ROOT": str(root / "conf"),
        "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
    }

    def git(*args):
        return subprocess.check_output(
            ["/usr/bin/git", "-C", source, "-c", "core.hooksPath=/dev/null", *args],
            env=env, stdin=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10,
        )

    git("init", "--template=", "--initial-branch=main")
    (source / ".lando.yml").write_text("name: sample\nservices: {web: {type: node:22}}\n")
    (source / ".gitignore").write_text(".lando.local.yml\n")
    (source / "demo.txt").write_text("committed\n")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init")
    return source, env, git


def invoke(binary, source, env, argv):
    return subprocess.run([binary, *argv, "--format=json"], cwd=source, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=10)


def snapshot(root):
    result = {}
    for path in sorted(root.rglob("*")):
        key = path.relative_to(root)
        if path.is_symlink():
            result[key] = ("link", os.readlink(path))
        elif path.is_dir():
            result[key] = ("directory",)
        else:
            result[key] = ("file", digest(path), path.stat().st_mode)
    return result


def controls(binary):
    def edit(git, source, *args):
        git("config", *args)

    def tracked(git, source, name, text):
        (source / name).write_text(text)
        git("add", name)
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "tracked")

    def tracked_override(r, s, g, e):
        name = ".lando.local.yml"
        (s / name).write_text("name: sample-local\n")
        g("add", "-f", name)
        g("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "override")

    variants = [
        ("hook config", lambda r, s, g, e: edit(g, s, "core.hooksPath", str(r))),
        ("filter config", lambda r, s, g, e: edit(g, s, "filter.marker.smudge", "touch unexpected")),
        ("include config", lambda r, s, g, e: edit(g, s, "include.path", str(r / "unknown"))),
        ("alternate objects", lambda r, s, g, e: (s / ".git/objects/info/alternates").write_text("/unknown\n")),
        ("symlink destination", lambda r, s, g, e: (r / "sample-feature").symlink_to(s)),
        ("occupied destination", lambda r, s, g, e: (r / "sample-feature").mkdir()),
        ("tracked attributes", lambda r, s, g, e: tracked(g, s, ".gitattributes", "* filter=marker\n")),
        ("tracked local override", tracked_override),
        ("existing state", lambda r, s, g, e: (r / "data").mkdir()),
        ("missing isolated context", lambda r, s, g, e: e.pop("LANDO_USER_CONF_ROOT")),
        ("environment setting", lambda r, s, g, e: e.update(LANDO_CONFIG__ROUTER__DEFAULT_DOMAIN="other.test")),
        ("uncertain source", lambda r, s, g, e: (s / ".lando.local.ts").touch()),
        ("symlink metadata", lambda r, s, g, e: (s / ".git/marker").symlink_to(s / ".git/config")),
        ("symlink state root", lambda r, s, g, e: (r / "conf").symlink_to(r / "outside")),
    ]
    rows = [(name, setup, CREATE) for name, setup in variants]
    rows.extend(("unsupported flag", lambda *_: None, arg) for arg in
                [(*CREATE, "--start"), (*CREATE, "--adopt"), (*CREATE, "--path", "another"),
                 (*CREATE, "--from-ref", "HEAD"), (*CREATE, "--seed-data"), (*LIST, "extra")])
    rows.extend(("list with existing state", setup, LIST) for name, setup in variants if name == "existing state")
    for name, setup, argv in rows:
        with tempfile.TemporaryDirectory(prefix="lando-worktree-native-") as tmp:
            root = Path(tmp)
            source, env, git = fixture(root)
            setup(root, source, git, env)
            before = snapshot(root)
            result = invoke(binary, source, env, argv)
            assert result.returncode == 2 and result.stderr == b"", (name, result)
            assert json.loads(result.stdout)["error"]["_tag"] == "NativeUnsupportedError", name
            assert snapshot(root) == before, name
    print(f"{len(rows)} read-only refusal checks passed")


def trace_refusal(binary, root, source, env, argv, *, git_reads):
    # Trace in a separate directory so the project snapshot includes every
    # file the command could have created inside the disposable fixture.
    with tempfile.TemporaryDirectory(prefix="lando-worktree-trace-") as trace_dir:
        trace = Path(trace_dir) / "syscalls"
        before = snapshot(root)
        result = subprocess.run(
            ["/usr/bin/strace", "-f", "-s", "512", "-e", "trace=execve,execveat,openat,getdents64",
             "-o", trace, binary, *argv, "--format=json"], cwd=source, env=env,
            stdin=subprocess.DEVNULL, capture_output=True, timeout=15,
        )
        assert result.returncode == 2 and result.stderr == b"", result
        assert json.loads(result.stdout)["error"]["_tag"] == "NativeUnsupportedError", result
        assert snapshot(root) == before
        calls = trace.read_text()
        assert ('execve("/usr/bin/git"' in calls) == git_reads, calls
        assert '"add", "--quiet", "--no-track", "--no-checkout"' not in calls, calls
        if not git_reads:
            assert ".lando.yml" not in calls and ".lando.local.yml" not in calls and "getdents64(" not in calls, calls
        assert b"OpaqueCanary" not in result.stdout + result.stderr


def early_refusals(binary):
    cases = [
        ("LANDO_CONFIG__TELEMETRY__ENABLED", None),
        ("LANDO_CONFIG__TELEMETRY__ENABLED", "true"),
        ("LANDO_CONFIG__TELEMETRY__ENABLED", "false "),
        ("LANDO_UNKNOWN_OVERRIDE", "OpaqueCanary"),
        ("lando_renderer", "OpaqueCanary"),
        ("LANDO_RENDERER", "OpaqueCanary"),
        ("LANDO_HOST_CONTEXT", "OpaqueCanary"),
        ("LANDO_CONFIG__USER_DATA_ROOT", "OpaqueCanary"),
    ]
    for key, value in cases:
        with tempfile.TemporaryDirectory(prefix="lando-worktree-native-") as tmp:
            root = Path(tmp)
            source, env, _ = fixture(root)
            if value is None:
                env.pop(key)
            else:
                env[key] = value
            for argv in (CREATE, LIST, ("--color=never", *CREATE)):
                trace_refusal(binary, root, source, env, argv, git_reads=False)
    print(f"{3 * len(cases)} environment refusals traced without Git or project reads")


def canonical_refusals(binary):
    for committed_unsupported in (False, True):
        with tempfile.TemporaryDirectory(prefix="lando-worktree-native-") as tmp:
            root = Path(tmp)
            source, env, git = fixture(root)
            landofile = source / ".lando.yml"
            valid = landofile.read_text()
            if committed_unsupported:
                landofile.write_text(valid.replace("type: node:22", "type: postgres"))
                git("add", ".lando.yml")
                git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "unsupported")
                landofile.write_text(valid)
            else:
                landofile.write_text(valid.replace("name: sample", "name: changed"))
            trace_refusal(binary, root, source, env, CREATE, git_reads=True)
    print("Dirty canonical config and unsupported HEAD refused before worktree registration")


def staged_and_hooks(binary):
    with tempfile.TemporaryDirectory(prefix="lando-worktree-native-") as tmp:
        root = Path(tmp)
        source, env, git = fixture(root)
        hooks = source / ".git/hooks"
        hooks.mkdir()
        for name in ("post-checkout", "reference-transaction"):
            path = hooks / name
            path.write_text(f"#!/bin/sh\nprintf ran > '{root / 'unexpected'}'\nexit 42\n")
            path.chmod(0o700)
        (source / "demo.txt").write_text("staged\n")
        git("add", "demo.txt")
        (source / "demo.txt").write_text("unstaged\n")
        (source / ".lando.local.yml").write_text("name: sample-local\n")
        index_bytes = (source / ".git/index").read_bytes()
        result = invoke(binary, source, env, CREATE)
        assert result.returncode == 0, result
        linked = root / "sample-feature"
        assert json.loads(result.stdout)["result"]["name"] == "sample-local-feature"
        assert (linked / "demo.txt").read_text() == "committed\n"
        assert (source / ".git/index").read_bytes() == index_bytes
        assert (source / "demo.txt").read_text() == "unstaged\n"
        assert not (root / "unexpected").exists()
        override = linked / ".lando.local.yml"
        override.write_text(override.read_text().replace("name: sample-", "name: other-"))
        assert invoke(binary, source, env, LIST).returncode == 2
        print("Staged index bytes, uncommitted data, inert hooks and modified override checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    binary = parser.parse_args().binary.resolve(strict=True)
    oracle(binary)
    controls(binary)
    early_refusals(binary)
    canonical_refusals(binary)
    staged_and_hooks(binary)
