"""Compare the scoped local edit CLI with the pinned compiled TypeScript CLI."""
import argparse
import grp
import hashlib
import json
import os
import pwd
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "acceptance"))
from gate import environment, snapshot

INIT = ["init", ".", "--recipe=empty", "--name=shop", "--yes", "--format=json"]
VIEW = ["app:config", "--format=json"]
SET = ["app:config", "set", "name", "shop-feature", "--local", "--format=json"]
GET = ["app:config", "get", "name", "--jq", ".result.value"]
DRY_UNSET = ["app:config", "unset", "name", "--local", "--dry-run", "--format=json"]
TYPO = ["app:config", "set", "name", "shop-typo", "--locla", "--format=json"]
UNSET = ["app:config:unset", "name", "--local", "--format=json"]
DRY_SET = SET[:-1] + ["--dry-run", SET[-1]]
WORKFLOW = [VIEW, DRY_SET, SET, SET, GET, DRY_UNSET, TYPO, UNSET, UNSET, GET]
CANARY = b"synthetic-never-print-594"


def invoke(binary, app, env, args, umask=0o077):
    result = subprocess.run([binary, *args], cwd=app, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=15, umask=umask)
    assert CANARY not in result.stdout + result.stderr
    return result.returncode, result.stdout, result.stderr


def content_state(app):
    return {name: (entry[2], entry[4]) for name, entry in snapshot(app).items() if name != "."}


def isolate(root):
    env = environment(root)
    (root / ".lando.stop").touch()
    app = root / "synthetic app"
    app.mkdir(mode=0o700)
    return app, env


def compare(native, reference, fixture_parent):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir=fixture_parent) as folder:
        root = Path(folder)
        app, env = isolate(root)
        assert invoke(reference, app, env, INIT)[0] == 0
        canonical = (app / ".lando.yml").read_bytes()
        assert hashlib.sha256(canonical).hexdigest() == "5f6ed2fa35a7ba1a969257df8cc18e56da2911823dbf623b925132bc53475d3b"
        unrelated = app / "notes.txt"
        unrelated.write_bytes(b"Keep this unchanged.\n")
        results = []
        for binary in (native, reference):
            records = []
            for command in ("app:config:set", "app:config:unset"):
                result = invoke(binary, app, env, [command, "--help"])
                assert result[0] == 0 and b"USAGE" in result[1], (binary, command, result)
            for index, args in enumerate(WORKFLOW):
                before = snapshot(app)
                result = invoke(binary, app, env, args)
                after = snapshot(app)
                if index not in (2, 7):
                    assert after == before, (binary, shlex.join(args))
                for name in (".lando.yml", "notes.txt"):
                    assert after[name] == before[name], (binary, name, args)
                if args != TYPO:
                    assert result[0] == 0, (binary, args, result)
                else:
                    assert result[0] == 2 and json.loads(result[1])["error"]["flag"] == "--locla"
                assert (app / ".lando.yml").read_bytes() == canonical
                assert unrelated.read_bytes() == b"Keep this unchanged.\n"
                records.append((result, content_state(app)))
            results.append(records)
            (app / ".lando.local.yml").unlink()
        for args, a, b in zip(WORKFLOW, *results, strict=True):
            assert a == b, (shlex.join(args), a, b)
        print(f"{len(WORKFLOW)} exact TypeScript CLI invocations and file-state comparisons after reference-only init")
    print("2 ordinary help routes retained")


def override_modes(native, reference, fixture_parent):
    for project_mode in (0o700, 0o755):
        with tempfile.TemporaryDirectory(prefix="lando-edit-", dir=fixture_parent) as folder:
            app, env = isolate(Path(folder))
            app.chmod(project_mode)
            assert invoke(reference, app, env, INIT, umask=0o022)[0] == 0
            expected = (app / ".lando.yml").read_bytes()
            for original_mode in (None, 0o640, 0o644):
                results = []
                for binary, created_mode in ((native, 0o600), (reference, 0o644)):
                    local = app / ".lando.local.yml"
                    if original_mode is not None:
                        local.write_bytes(b"name: old\n")
                        local.chmod(original_mode)
                    mode = original_mode if original_mode is not None else created_mode
                    result = invoke(binary, app, env, SET, umask=0o022)
                    assert local.stat().st_mode & 0o777 == mode and local.read_bytes() == b"name: shop-feature\n"
                    read = invoke(binary, app, env, GET, umask=0o022)
                    unset = invoke(binary, app, env, UNSET, umask=0o022)
                    results.append((result, read, unset))
                    assert local.stat().st_mode & 0o777 == mode
                    assert local.read_bytes() == b""
                    assert (app / ".lando.yml").read_bytes() == expected
                    local.unlink()
                assert results[0] == results[1] and all(result[0] == 0 for result in results[0])
    print("0700 and 0755 projects preserve existing modes; new native overrides are deliberately 0600")


def refusal(native, change, args=SET, env_update=None):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir="/tmp") as folder:
        root = Path(folder)
        app, env = isolate(root)
        (app / ".lando.yml").write_text("name: shop\n")
        change(root, app)
        # Admission leaves this empty lock behind on every run; anything else is a side effect.
        data = Path(env["LANDO_USER_DATA_ROOT"])
        data.mkdir(parents=True)
        (data / "in-use.lck").touch(mode=0o600)
        before = snapshot(root)
        status, stdout, stderr = invoke(native, app, env | (env_update or {}), args)
        assert status == 2 and not stderr and snapshot(root) == before, (change, status)
        reply = json.loads(stdout)
        assert reply["ok"] is False and reply["error"]["_tag"] == "NativeUnsupportedError"
        assert "result" not in reply


def controls(native):
    refusal(native, lambda _, app: (app / ".lando.base.yml").write_text("name: alternate\n"))
    refusal(native, lambda _, app: (app / ".env").write_bytes(CANARY))
    refusal(native, lambda _, app: (app / ".lando.local.yml").symlink_to(".lando.yml"))
    refusal(native, lambda _, app: (app / ".lando.local.yml").hardlink_to(app / ".lando.yml"))
    refusal(native, lambda _, app: (app / ".lando.yml").write_bytes(b"secret: " + CANARY))
    refusal(native, lambda _, app: (app / ".lando.yml").write_text("name: one\nname: two\n"))
    refusal(native, lambda _, app: app.chmod(0o757))
    refusal(native, lambda _, app: (app / ".lando.yml").chmod(0o666))
    refusal(native, lambda *_: None, env_update={"LANDO_PRIVATE_HINT": CANARY.decode()})
    print("9 stale-shape, unsafe path, ownership mode and nondisclosure refusals")


def typed_input(native, reference):
    """A value or flag typed under a name that is not secret is shown as the reference shows it."""
    for args in (SET[:3] + ["password-hint"] + SET[4:], SET[:-2] + ["--locale", "--format=json"]):
        results = []
        with tempfile.TemporaryDirectory(prefix="lando-edit-", dir="/tmp") as folder:
            app, env = isolate(Path(folder))
            local = app / ".lando.local.yml"
            for binary in (native, reference):
                (app / ".lando.yml").write_text("name: shop\n")
                result = invoke(binary, app, env, args)
                results.append((result, local.read_bytes() if local.exists() else None))
                local.unlink(missing_ok=True)
        assert results[0] == results[1], (args, results)
    print("2 typed values and unknown flags reported exactly like the reference")


def stale(native):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir="/tmp") as folder:
        root = Path(folder)
        app, env = isolate(root)
        canonical = app / ".lando.yml"
        canonical.write_text("name: shop\n")
        local = app / ".lando.local.yml"
        local.write_text("name: old\n")
        local.chmod(0o600)
        hook = root / "hook.so"
        source = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>

int fsync(int fd) {
    // Simulate another writer during staged publication.
    int local = open(".lando.local.yml", O_WRONLY | O_TRUNC | O_NOFOLLOW);
    if (local < 0 || write(local, "name: concurrent\n", 17) != 17 || close(local)) _exit(125);
    return ((int (*)(int))dlsym(RTLD_NEXT, "fsync"))(fd);
}
"""
        subprocess.run(["cc", "-shared", "-fPIC", "-x", "c", "-", "-o", hook],
                       input=source.encode(), check=True)
        status, out, err = invoke(native, app, env | {"LD_PRELOAD": str(hook)}, SET)
        assert status == 1 and not err and json.loads(out)["error"]["_tag"] == "ConfigWriteConflictError"
        assert local.read_bytes() == b"name: concurrent\n"
        assert canonical.read_bytes() == b"name: shop\n"
        assert sorted(p.name for p in app.iterdir()) == [".lando.local.yml", ".lando.yml"]
        print("Concurrent change during staging refused and competing edit preserved")


def protected_paths(native):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir="/tmp") as folder:
        root = Path(folder)
        env = environment(root)
        for path in (".git/sub", ".GiT/sub", ".lando/scripts/sub", ".LaNdO/ScRiPtS/sub", ".github/sub"):
            app = root / path
            app.mkdir(parents=True, mode=0o700)
            (app / ".lando.yml").write_text("name: shop\n")
            before = snapshot(app)
            status, stdout, stderr = invoke(native, app, env, SET)
            assert not stderr
            if path == ".github/sub":
                assert status == 0 and (app / ".lando.local.yml").read_text() == "name: shop-feature\n"
            else:
                assert status == 2 and snapshot(app) == before
                assert json.loads(stdout)["error"]["_tag"] == "NativeUnsupportedError"
        print("Template protected-path checks reject four Git/scripts paths and allow .github")


def private_group():
    account = pwd.getpwuid(os.getuid())
    return not grp.getgrgid(account.pw_gid).gr_mem and [
        row.pw_name for row in pwd.getpwall() if row.pw_gid == account.pw_gid] == [account.pw_name]


def ancestry(native, fixture_parent, unsupported_fixture_parent):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir=fixture_parent) as folder:
        root = Path(folder)
        env = environment(root)
        (root / ".lando.stop").touch()
        for mode in (0o755, 0o775, 0o1777):
            parent = root / f"ancestor-{mode:o}"
            parent.mkdir()
            parent.chmod(mode)
            app = parent / "synthetic-app"
            app.mkdir(mode=0o700)
            (app / ".lando.yml").write_text("name: shop\n")
            before = snapshot(parent)
            status, out, err = invoke(native, app, env, SET)
            assert not err
            # Only a group nobody else is in may write above the project.
            if mode == 0o755 or mode == 0o775 and private_group():
                assert status == 0 and (app / ".lando.local.yml").read_text() == "name: shop-feature\n"
            else:
                assert status == 2 and snapshot(parent) == before
                assert json.loads(out)["error"]["_tag"] == "NativeUnsupportedError"
        print("Ordinary and private-group ancestors accepted, writable ancestors refused without changes")
    if unsupported_fixture_parent is not None:
        with tempfile.TemporaryDirectory(prefix="lando-edit-", dir=unsupported_fixture_parent) as folder:
            root = Path(folder)
            app, env = isolate(root)
            (app / ".lando.yml").write_text("name: shop\n")
            before = snapshot(app)
            status, out, err = invoke(native, app, env, SET)
            assert status == 2 and not err and snapshot(app) == before
            assert json.loads(out)["error"]["_tag"] == "NativeUnsupportedError"
        print("Owned private project on unsupported storage refused without changes")


def settlement(native):
    with tempfile.TemporaryDirectory(prefix="lando-edit-", dir="/tmp") as folder:
        root = Path(folder)
        hook = root / "sync.so"
        source = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int fsync(int fd) {
    struct stat st;
    const char *fault = getenv("EDIT_TEST_FAULT");
    if (fstat(fd, &st) || !fault) _exit(125);
    if (S_ISREG(st.st_mode) && !strcmp(fault, "ancestor") && chmod("..", 0777)) _exit(125);
    if (S_ISDIR(st.st_mode) && !strcmp(fault, "published-ancestor") && chmod("..", 0777)) _exit(125);
    if ((S_ISDIR(st.st_mode) && !strcmp(fault, "dir")) ||
        (S_ISREG(st.st_mode) && !strcmp(fault, "file"))) {
        errno = EIO;
        return -1;
    }
    if (S_ISDIR(st.st_mode) && !strcmp(fault, "verify")) {
        int local = open(".lando.local.yml", O_WRONLY | O_TRUNC | O_NOFOLLOW);
        if (local < 0 || write(local, "name: concurrent\n", 17) != 17 || close(local)) _exit(125);
    }
    return ((int (*)(int))dlsym(RTLD_NEXT, "fsync"))(fd);
}
"""
        subprocess.run(["cc", "-shared", "-fPIC", "-x", "c", "-", "-o", hook],
                       input=source.encode(), check=True)
        for fault in ("file", "dir", "verify", "ancestor", "published-ancestor"):
            for existing in (False, True):
                case = root / f"{fault}-{int(existing)}"
                case.mkdir()
                app, env = isolate(case)
                canonical = app / ".lando.yml"
                canonical.write_bytes(b"name: shop\n")
                local = app / ".lando.local.yml"
                if existing:
                    local.write_bytes(b"name: old\n")
                    local.chmod(0o600)
                note = app / "notes.txt"
                note.write_bytes(b"unrelated\n")
                before = snapshot(app)
                injected = env | {"LD_PRELOAD": str(hook), "EDIT_TEST_FAULT": fault}
                status, out, err = invoke(native, app, injected, SET)
                assert not err
                after = snapshot(app)
                if fault in ("file", "ancestor"):
                    assert status == 2 and after == before, (fault, existing, status, out)
                    assert json.loads(out)["error"]["_tag"] == "NativeUnsupportedError"
                else:
                    assert status == 1 and json.loads(out)["error"]["_tag"] == "LocalConfigPublicationUncertainError"
                    expected = b"name: concurrent\n" if fault == "verify" else b"name: shop-feature\n"
                    assert local.read_bytes() == expected and local.stat().st_mode & 0o777 == 0o600
                    assert after[".lando.yml"] == before[".lando.yml"]
                    assert after["notes.txt"] == before["notes.txt"]
                    assert set(after) == {".", ".lando.yml", ".lando.local.yml", "notes.txt"}
        print("10 fault controls cover prepublication refusal, changed ancestry and uncertain publication")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--fixture-parent", type=Path, default=Path("/tmp"))
    parser.add_argument("--unsupported-fixture-parent", type=Path)
    args = parser.parse_args()
    native = args.native.resolve(strict=True)
    reference = args.reference.resolve(strict=True)
    receipt = reference.with_suffix(".source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as stream:
        assert hashlib.file_digest(stream, "sha256").hexdigest() == receipt[1]
    compare(native, reference, args.fixture_parent)
    override_modes(native, reference, args.fixture_parent)
    controls(native)
    typed_input(native, reference)
    stale(native)
    protected_paths(native)
    ancestry(native, args.fixture_parent, args.unsupported_fixture_parent)
    settlement(native)
