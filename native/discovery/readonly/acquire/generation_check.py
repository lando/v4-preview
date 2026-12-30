"""Qualify the native generation workflow against the pinned compiled CLI."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import shlex
from stat import S_IMODE
import struct
import sys
from tempfile import TemporaryDirectory

from check import fixture_record, ordinary_linux, slice_cases, snapshot
from cli_trial import no_open
from refresh_check import REFRESH, TAB, invoke, named_record, paths

EMPTY = b"lando-completion 1 none\n"


def slots(app, fixed, data):
    root, file = app.stat(), (app / ".lando.yml").stat()
    identity = struct.pack("<QQQQ", root.st_dev, root.st_ino, file.st_dev, file.st_ino).hex()
    generation = sha256(b"static-3-generation-v1\0" + identity.encode() + b"\0" + data).hexdigest()
    tooling = fixed.parent.with_name(f"{fixed.parent.name}-{generation}") / fixed.name
    return named_record(tooling), tooling


def published(reply, app, env, cache, fixed, task):
    assert reply.returncode == 0, reply
    expected = fixture_record(app, env, cache, task)
    named, tooling = slots(app, fixed, expected)
    result = json.loads(reply.stdout)
    assert result["ok"] and result["result"]["appCommandCachePath"] == str(named), result
    for record in (named, tooling):
        assert record.read_bytes() == expected
        mode = record.lstat()
        assert S_IMODE(mode.st_mode) == 0o600 and mode.st_nlink == 1 and not record.is_symlink()
    assert named.stat().st_ino != tooling.stat().st_ino
    return named, tooling


def historical_workflows(binary, reference, work):
    cases = [c for c in slice_cases({"templates": []}) if c.name.startswith("cache/")]
    assert len(cases) == 7
    tabs = refreshes = 0
    for case in cases:
        label = case.name.removeprefix("cache/")
        root = work / label
        env, app, cwd, cache, fixed = paths(root, case.nested)
        ref_root = work / ("ref-" + label)
        ref_env, ref_app, ref_cwd, _, ref_fixed = paths(ref_root, case.nested)
        old = {}
        for i, (command, status) in enumerate(case.steps):
            if i in case.edits:
                leaf, data = case.edits[i]
                (app / leaf).write_bytes(data)
                (ref_app / leaf).write_bytes(data)
            if i == case.corrupt_before:
                tooling.write_bytes(b"{}")
                ref_fixed.with_name("commands.bin").write_bytes(b"{}")
            before = snapshot(root)
            args = shlex.split(command)
            ref = invoke(reference, ref_cwd, ref_env, args)
            actual = invoke(binary, cwd, env, args)
            assert (ref.returncode, actual.returncode) == (status, status), (case.name, i, ref, actual)
            if i in case.index_tasks:
                named, tooling = published(actual, app, env, cache, fixed, case.index_tasks[i])
                ref_named = named_record(ref_fixed).with_name("commands.bin")
                assert ref_named.is_file()
                expected_path = json.dumps(str(ref_named)).encode()
                assert ref.stdout.count(expected_path) == 1, ref
                assert actual.stdout == ref.stdout.replace(expected_path, json.dumps(str(named)).encode()), (ref, actual)
                after = snapshot(root)
                changed = {p for p in before.keys() | after.keys() if before.get(p) != after.get(p)}
                allowed = {str(p.relative_to(root)) for p in (cache.parent, cache, cache / "apps",
                           named.parent, tooling.parent, named, tooling)}
                assert changed <= allowed, changed - allowed
                assert not (set(old) & {named, tooling})
                for previous, (data, ino) in old.items():
                    assert previous.read_bytes() == data and previous.stat().st_ino == ino
                old.update({p: (p.read_bytes(), p.stat().st_ino) for p in (named, tooling)})
                refreshes += 1
            else:
                assert actual.stdout == ref.stdout == case.replies[i], (case.name, i, ref, actual)
                assert before == snapshot(root)
                tabs += 1
        if label == "recompile":
            assert len(old) == 4 and len(list(cache.rglob("commands.v1.json"))) == 4
    assert (len(cases), refreshes, tabs) == (7, 8, 27)
    print("7/7 separate native workflows, 8 exact refresh results with artifact-path substitution, 27 exact Tabs")


def controls(binary, work):
    root = work / "controls"
    env, app, cwd, cache, fixed = paths(root)
    source = app / ".lando.yml"
    named, tooling = slots(app, fixed, fixture_record(app, env, cache))
    for folder in (cache, cache / "apps", named.parent, tooling.parent):
        folder.mkdir(mode=0o700)
    target = root / "foreign"
    target.write_bytes(b"unrelated")

    def denied(profile=env, watched=()):
        before = snapshot(root)
        with no_open(*watched):
            result = invoke(binary, cwd, profile, REFRESH)
        assert result.returncode == 2 and not json.loads(result.stdout)["ok"], result
        assert snapshot(root) == before

    denied(env | {"LANDO_UNKNOWN_OVERRIDE": "synthetic"}, (source,))
    denied(env | {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, (source,))
    for entry, peer in ((named, tooling), (tooling, named)):
        entry.symlink_to(target)
        denied(watched=(target,))
        assert not peer.exists()
        entry.unlink()
        entry.write_bytes(b"unrelated")
        entry.chmod(0o644)
        assert S_IMODE(entry.stat().st_mode) == 0o644
        denied(watched=(entry,))
        assert not peer.exists()
        entry.unlink()

    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(lambda _: invoke(binary, cwd, env, REFRESH), range(2)))
    assert any(r.returncode == 0 for r in replies) and all(r.returncode in (0, 2) for r in replies)
    assert (named, tooling) == published(next(r for r in replies if r.returncode == 0), app, env, cache, fixed, "lint")
    cold = snapshot(root)
    assert invoke(binary, cwd, env, REFRESH).returncode == 0 and cold == snapshot(root)
    assert invoke(binary, cwd, env, TAB).stdout == EMPTY + b"lint\n"

    # Replace the source inode with identical bytes and mtime. The old
    # generation stays on disk and must not become current.
    mtime = source.stat().st_mtime_ns
    data = source.read_bytes()
    moved = source.with_name("old.yaml")
    source.rename(moved)
    source.write_bytes(data)
    os.utime(source, ns=(mtime, mtime))
    assert invoke(binary, cwd, env, TAB).stdout == EMPTY
    replaced, updated = published(invoke(binary, cwd, env, REFRESH), app, env, cache, fixed, "lint")
    assert replaced != named and updated != tooling and all(p.exists() for p in (named, tooling))
    assert invoke(binary, cwd, env, TAB).stdout == EMPTY + b"lint\n"

    # Install a fixed-slot compatibility record using CLI-produced bytes.
    # A present invalid current generation must not consult this record.
    fixed.parent.mkdir(mode=0o700)
    fixed.write_bytes(updated.read_bytes())
    fixed.chmod(0o600)
    updated.write_bytes(b"{}")
    before = snapshot(root)
    with no_open(fixed):
        assert invoke(binary, cwd, env, TAB).stdout == EMPTY
    assert snapshot(root) == before
    denied(watched=())
    updated.unlink()
    cache.chmod(0o755)  # Legacy readers accept owned directories without shared write bits.
    assert invoke(binary, cwd, env, TAB).stdout == EMPTY + b"lint\n"
    source.write_bytes(data + b"# changed\n")
    assert invoke(binary, cwd, env, TAB).stdout == EMPTY
    print("Refusal/no-change, concurrent create, identity replacement and fixed-slot compatibility passed")


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux() or len(sys.argv) != 3:
        raise SystemExit("Usage: python3 -B generation_check.py NATIVE_BINARY REFERENCE_BINARY")
    binary, reference = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    receipt = reference.with_suffix(".source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as stream:
        assert file_digest(stream, "sha256").hexdigest() == receipt[1]
    with TemporaryDirectory(prefix="lando-generations-", dir="/tmp") as temp:
        work = Path(temp)
        historical_workflows(binary, reference, work)
        controls(binary, work)
