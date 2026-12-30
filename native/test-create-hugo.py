"""Exercise the integrated provider-free Hugo route in private synthetic roots."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
CLI = ROOT / "dist/lando"
ASSETS = ROOT.parent / "templates/hugo/files"
ARGS = ["create", "hugo", "my-site", "--yes", "--format=json"]


def run(work, args=ARGS, overrides=None):
    return subprocess.run([CLI, *args], cwd=work, env={"PATH": "/usr/bin:/bin", **(overrides or {})}, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=10)


with tempfile.TemporaryDirectory(dir="/tmp", prefix="lando-hugo-") as directory:
    work = Path(directory) / "work"
    work.mkdir(mode=0o700)
    keep = work / "keep.txt"
    keep.write_bytes(b"preserve\n")
    sentinel = keep.stat()
    target = work / "my-site"
    expected = {str(p.relative_to(ASSETS)): p.read_bytes() for p in ASSETS.rglob("*")
                if p.is_file() and p.suffix != ".tmpl"}
    expected["hugo.toml"] = b"baseURL = '/'\nlocale = 'en-us'\ntitle = \"my-site\"\n"
    plan = run(work, ARGS + ["--dry-run"])
    assert plan.returncode == 0 and not plan.stderr and set(work.iterdir()) == {keep}, plan
    meta = json.loads(plan.stdout)
    assert meta["command"] == "apps:create" and meta["ok"] is True
    preview = meta["result"]
    assert preview["status"] == "planned" and preview["destination"] == str(target)
    assert preview["approval"] == dict(requirement="exempt", trustReasons=[], items=[])
    receipts = [dict(path=path, action="render" if path == "hugo.toml" else "copy", mode="0644",
                     replaced=False, existed=False, digest=sha256(data).hexdigest(), byteLength=len(data))
                for path, data in sorted(expected.items())]
    assert preview["files"] == receipts
    for args in (ARGS + ["--add"], ARGS + ["--start"], ARGS + ["--trust"],
                 ARGS[:2] + ["../escape"] + ARGS[3:], ARGS[:1] + ["./hugo"] + ARGS[2:],
                 ARGS[:1] + ["redis"] + ARGS[2:], ARGS[:3] + ARGS[4:]):
        assert run(work, args).returncode != 0 and set(work.iterdir()) == {keep}, args
    assert run(work, overrides={"LANDO_CONFIG__TEMPLATES": "unknown"}).returncode == 2
    assert set(work.iterdir()) == {keep}
    work.chmod(0o755)
    assert run(work).returncode != 0 and set(work.iterdir()) == {keep}
    work.chmod(0o700)
    target.symlink_to("missing")
    assert run(work).returncode != 0 and target.is_symlink()
    target.unlink()
    target.mkdir()
    assert run(work).returncode != 0 and list(target.iterdir()) == []
    target.rmdir()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(run, [work, work]))
    assert sorted(result.returncode for result in results) == [0, 1], results
    created = json.loads(next(item.stdout for item in results if item.returncode == 0))["result"]
    assert created["status"] == "created" and created["consent"] == "exempt" and created["started"] is False
    assert created["files"] == receipts
    assert set(work.iterdir()) == {target, keep}
    assert {str(p.relative_to(target)): p.read_bytes() for p in target.rglob("*") if p.is_file()} == expected
    assert all((target / path).stat().st_mode & 0o777 == 0o644 for path in expected)
    assert keep.stat().st_ino == sentinel.st_ino and keep.read_bytes() == b"preserve\n"
print("Hugo plan, receipts, seven file bodies and modes, refusals and concurrent no-replacement passed")
