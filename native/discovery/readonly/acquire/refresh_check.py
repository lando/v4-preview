"""Exercise real static refresh and Tab without pre-seeding successful records."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import shlex
from stat import S_IMODE
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import APP, digest, environment, fixture_record, ordinary_linux, slice_cases, snapshot
from cli_trial import no_open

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


def historical(binary, work):
    trials = [case for case in slice_cases({"templates": []}) if case.name.startswith("cache/")]
    assert len(trials) == 7
    tabs = first = 0
    for case in trials:
        root = work / case.name.removeprefix("cache/")
        env, app, cwd, cache, record = paths(root, case.nested)
        for i, (command, _) in enumerate(case.steps):
            if i in case.edits:
                name, content = case.edits[i]
                (app / name).write_bytes(content)
            if i == case.corrupt_before:
                record.write_bytes(b"{}")
            before = snapshot(root)
            reply = invoke(binary, cwd, env, shlex.split(command))
            if i in case.index_tasks:
                payload = json.loads(reply.stdout)
                if i == min(case.index_tasks):
                    assert reply.returncode == 0 and payload["ok"], reply
                    assert S_IMODE(record.stat().st_mode) == 0o600
                    assert record.read_bytes() == fixture_record(app, env, cache, case.index_tasks[i])
                    after = snapshot(root)
                    assert set(after) - set(before) == {
                        str(p.relative_to(root)) for p in (cache, cache / "apps", record.parent, record)
                    }
                    assert all(after[p] == before[p] for p in before if p != "home")
                    first += 1
                else:
                    assert case.name == "cache/recompile"
                    assert reply.returncode == 2 and not payload["ok"], reply
                    assert before == snapshot(root)
                continue
            expected = case.replies[i]
            if case.name == "cache/recompile" and i == 4:
                expected = b"lando-completion 1 none\n"
            assert (reply.returncode, reply.stdout) == (0, expected), reply
            assert before == snapshot(root)
            tabs += 1
    print(f"{first} first publications and {tabs} Tab steps, including deliberate recompile refusal")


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
    record.symlink_to(foreign)
    refused(watched=[foreign])
    record.unlink()
    record.write_bytes(b"preserve me")
    record.chmod(0o644)
    refused(watched=[record])
    record.unlink()
    assert invoke(binary, cwd, env, REFRESH).returncode == 0
    before = snapshot(root)
    inode = record.stat().st_ino
    assert invoke(binary, cwd, env, REFRESH).returncode == 0
    assert snapshot(root) == before and record.stat().st_ino == inode
    print("Seven refusal controls preserved the tree. Repeated refresh preserved bytes and inode.")


def concurrent(binary, work):
    root = work / "concurrent"
    env, app, cwd, cache, record = paths(root)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: invoke(binary, cwd, env, REFRESH), range(2)))
    assert any(result.returncode == 0 for result in results), results
    assert all(result.returncode in (0, 2) for result in results), results
    assert record.read_bytes() == fixture_record(app, env, cache)
    assert list(cache.rglob("commands.v1.json")) == [record]
    assert invoke(binary, cwd, env, TAB).stdout == b"lando-completion 1 none\nlint\n"
    print("Two concurrent refreshes left one complete canonical record")


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux() or len(sys.argv) != 2:
        raise SystemExit("Usage: python3 -B refresh_check.py NATIVE_BINARY as an ordinary Linux user")
    binary = Path(sys.argv[1]).resolve(strict=True)
    with TemporaryDirectory(prefix="lando-refresh-", dir="/tmp") as tmp:
        work = Path(tmp)
        historical(binary, work)
        refusal(binary, work)
        concurrent(binary, work)
