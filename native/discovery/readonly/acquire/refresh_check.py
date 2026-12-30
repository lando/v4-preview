"""Exercise real static refresh and Tab without pre-seeding successful records."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest
import json
from pathlib import Path
import shlex
from stat import S_IMODE
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import APP, digest, environment, fixture_record, ordinary_linux, slice_cases, snapshot
from cli_trial import no_open
from controls import index_files, valid_indexes

REFRESH = ["app:cache:refresh", "--format=json"]
TAB = ["__internal:complete", "1", "bash", "1", "lando", "lin"]


def invoke(binary, cwd, env, args):
    reply = subprocess.run([binary, *args], cwd=cwd, env=env, input=b"",
                           capture_output=True, timeout=10)
    assert not reply.stderr, reply
    return reply


def paths(root, nested=False):
    root.mkdir()
    env = environment(root)
    app = root / "synthetic app"
    cwd = app / "nested" if nested else app
    cwd.mkdir(parents=True)
    for name, body in APP.items():
        (app / name).write_bytes(body)
    cache = Path(env["LANDO_USER_CACHE_ROOT"])
    record = cache / "apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    return env, app, cwd, cache, record


def named_record(record):
    return record.parent.with_name(record.parent.name.replace("tooling-", "demo-", 1)) / record.name


def historical(binary, reference, work):
    trials = [case for case in slice_cases({"templates": []}) if case.name.startswith("cache/")]
    assert len(trials) == 7
    tabs = first = comparisons = 0
    for case in trials:
        root = work / case.name.removeprefix("cache/")
        env, app, cwd, cache, record = paths(root, case.nested)
        ref_env, _, ref_cwd, _, ref_record = paths(root.with_name("reference-" + root.name), case.nested)
        ref_app = ref_cwd.parent if case.nested else ref_cwd
        named = named_record(record)
        for i, (command, _) in enumerate(case.steps):
            if i in case.edits:
                name, content = case.edits[i]
                (app / name).write_bytes(content)
                (ref_app / name).write_bytes(content)
            if i == case.corrupt_before:
                record.write_bytes(b"{}")
                ref_record.with_name("commands.bin").write_bytes(b"{}")
            before = snapshot(root)
            args = shlex.split(command)
            oracle = invoke(reference, ref_cwd, ref_env, args)
            assert oracle.returncode == 0, oracle
            reply = invoke(binary, cwd, env, args)
            if i in case.index_tasks:
                payload = json.loads(reply.stdout)
                if i == min(case.index_tasks):
                    assert reply.returncode == 0 and payload["ok"], reply
                    assert valid_indexes(index_files(root, app, case.index_tasks[i]))
                    assert S_IMODE(record.stat().st_mode) == 0o600
                    assert named.stat().st_ino != record.stat().st_ino
                    expected = json.loads(oracle.stdout)
                    reference_path = named_record(ref_record).with_name("commands.bin")
                    assert expected["result"]["appCommandCachePath"] == str(reference_path)
                    assert reference_path.is_file()
                    # Compare the response bytes with the sole intentional
                    # substitution of the actual native artifact path.
                    assert reply.stdout == oracle.stdout.replace(
                        json.dumps(str(reference_path)).encode(), json.dumps(str(named)).encode())
                    comparisons += 1
                    assert record.read_bytes() == fixture_record(app, env, cache, case.index_tasks[i])
                    after = snapshot(root)
                    assert set(after) - set(before) == {
                        str(p.relative_to(root)) for p in (cache, cache / "apps", named.parent, named, record.parent, record)
                    }
                    assert all(after[p] == before[p] for p in before if p != "home")
                    first += 1
                else:
                    assert case.name == "cache/recompile"
                    assert reply.returncode == 2 and not payload["ok"], reply
                    assert before == snapshot(root)
                continue
            expected = case.replies[i]
            assert oracle.stdout == expected
            if case.name == "cache/recompile" and i == 4:
                expected = b"lando-completion 1 none\n"
            assert (reply.returncode, reply.stdout) == (0, expected), reply
            assert before == snapshot(root)
            tabs += 1
    assert first == comparisons == 7 and tabs == 27
    print("Seven native index pairs passed the existing artifact validator")
    print("Seven exact refresh responses after substituting only the native artifact path")
    print("26 exact reference Tabs plus one deliberate stale recompile fallback")


def refusal(binary, work):
    root = work / "admission"
    env, app, cwd, cache, record = paths(root)
    source = app / ".lando.yml"

    def refused(settings=env, watched=()):
        before = snapshot(root)
        if watched:
            with no_open(*watched):
                reply = invoke(binary, cwd, settings, REFRESH)
        else:
            reply = invoke(binary, cwd, settings, REFRESH)
        assert reply.returncode == 2 and not json.loads(reply.stdout)["ok"], reply
        assert snapshot(root) == before

    refused(env | {"LANDO_UNKNOWN_OVERRIDE": "synthetic"}, [source])
    refused(env | {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}, [source])
    refused(env | {"LANDO_CONFIG__USER_CACHE_ROOT": str(root / "alias")}, [source])
    (app / "package.json").write_text("{}")
    refused(watched=[source])
    (app / "package.json").unlink()
    cache.mkdir()
    cache.chmod(0o755)
    refused()
    cache.chmod(0o700)
    record.parent.mkdir(parents=True, mode=0o700)
    (cache / "apps").chmod(0o700)
    foreign = root / "foreign"
    foreign.write_bytes(b"preserve me")
    named = named_record(record)
    named.parent.mkdir(mode=0o700)
    for target in (record, named):
        target.symlink_to(foreign)
        refused(watched=[foreign])
        target.unlink()
        target.write_bytes(b"preserve me")
        target.chmod(0o644)
        assert S_IMODE(target.stat().st_mode) == 0o644
        refused(watched=[target])
        target.unlink()
    assert invoke(binary, cwd, env, REFRESH).returncode == 0
    before = snapshot(root)
    inode = record.stat().st_ino
    assert invoke(binary, cwd, env, REFRESH).returncode == 0
    assert snapshot(root) == before and record.stat().st_ino == inode
    named_inode = named.stat().st_ino
    # Simulate loss of the tooling name after a completed refresh. The named
    # bytes here came from the CLI, not a pre-seeded fixture.
    record.unlink()
    assert invoke(binary, cwd, env, REFRESH).returncode == 0
    assert named.stat().st_ino == named_inode
    assert valid_indexes(index_files(root, app, "lint"))
    # A canonical-size 0600 file with foreign bytes is no more replaceable
    # than a symlink, even when the companion is a legitimate index.
    index = named.read_bytes()
    record.write_bytes(b"X" * len(index))
    refused()
    assert named.read_bytes() == index
    print("Ten refusal controls preserved the tree. Exact no-op and named-first recovery passed.")


def concurrent(binary, work):
    root = work / "concurrent"
    env, app, cwd, cache, record = paths(root)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: invoke(binary, cwd, env, REFRESH), range(2)))
    assert any(result.returncode == 0 for result in results), results
    assert all(result.returncode in (0, 2) for result in results), results
    assert record.read_bytes() == fixture_record(app, env, cache)
    assert set(cache.rglob("commands.v1.json")) == {record, named_record(record)}
    assert valid_indexes(index_files(root, app, "lint"))
    assert invoke(binary, cwd, env, TAB).stdout == b"lando-completion 1 none\nlint\n"
    print("Two concurrent refreshes left matching complete records")


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux() or len(sys.argv) != 3:
        raise SystemExit("Usage: python3 -B refresh_check.py NATIVE_BINARY REFERENCE_BINARY as an ordinary Linux user")
    binary = Path(sys.argv[1]).resolve(strict=True)
    reference = Path(sys.argv[2]).resolve(strict=True)
    receipt = reference.with_suffix(".source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as stream:
        assert file_digest(stream, "sha256").hexdigest() == receipt[1]
    with TemporaryDirectory(prefix="lando-refresh-", dir="/tmp") as tmp:
        work = Path(tmp)
        historical(binary, reference, work)
        refusal(binary, work)
        concurrent(binary, work)
