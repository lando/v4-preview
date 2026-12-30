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
    ancestor = Path(directory) / "ancestor"
    ancestor.mkdir(mode=0o700)
    work = ancestor / "work"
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
    for args in (ARGS[:4] + ["--json"], ARGS + ["--add"], ARGS + ["--start"], ARGS + ["--trust"],
                 ARGS[:2] + ["../escape"] + ARGS[3:], ARGS[:1] + ["./hugo"] + ARGS[2:],
                 ARGS[:1] + ["redis"] + ARGS[2:], ARGS[:3] + ARGS[4:]):
        assert run(work, args).returncode != 0 and set(work.iterdir()) == {keep}, args
    assert run(work, overrides={"LANDO_CONFIG__TEMPLATES": "unknown"}).returncode == 2
    assert set(work.iterdir()) == {keep}
    work.chmod(0o775)
    assert run(work).returncode != 0 and set(work.iterdir()) == {keep}
    work.chmod(0o755)
    target.symlink_to("missing")
    assert run(work).returncode != 0 and target.is_symlink()
    target.unlink()
    target.mkdir()
    assert run(work).returncode != 0 and list(target.iterdir()) == []
    target.rmdir()
    work.parent.chmod(0o777)
    assert run(work).returncode != 0 and set(work.iterdir()) == {keep}
    work.parent.chmod(0o700)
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

    def init(site=target, args=None):
        return run(site, args or ["apps:init", ".", "--format", "json", "-y", "--recipe", "hugo", "--name=my-site"])

    def file_state(site):
        return {p.relative_to(site): (p.stat().st_ino, p.stat().st_mode, p.read_bytes())
                for p in site.rglob("*") if p.is_file()}

    before_init = file_state(target)
    landofile = target / ".lando.yml"
    marker = target / ".lando.ts"
    marker.symlink_to("missing")
    conflict = init()
    assert conflict.returncode == 1 and json.loads(conflict.stdout)["error"]["_tag"] == "InitTargetExistsError"
    assert marker.is_symlink() and not landofile.exists()
    marker.unlink()
    unexpected = target / "unrelated"
    unexpected.touch()
    assert init().returncode == 1 and not landofile.exists()
    unexpected.unlink()
    (target / "hugo.toml").write_bytes(b"# modified\n")
    assert init().returncode == 1 and not landofile.exists()
    (target / "hugo.toml").write_bytes(expected["hugo.toml"])
    assert file_state(target) == before_init
    link = work / "linked.toml"
    link.hardlink_to(target / "hugo.toml")
    assert init().returncode == 1 and not landofile.exists()
    link.unlink()
    layouts = target / "layouts"
    held = work / "held"
    layouts.rename(held)
    layouts.symlink_to(held, target_is_directory=True)
    assert init().returncode == 1 and not landofile.exists()
    layouts.unlink()
    held.rename(layouts)
    for args in (["init", ".", "--recipe=hugo", "--format=json"],
                 ["init", ".", "--recipe=hugo", "--yes", "--json"],
                 ["init", ".", "--recipe=hugo", "--yes", "--dry-run", "--format=json"],
                 ["init", ".", "--recipe=hugo", "--yes", "--name=other", "--format=json"]):
        assert init(args=args).returncode != 0 and not landofile.exists()
    with ThreadPoolExecutor(max_workers=2) as pool:
        direct = pool.submit(init, work, ["init", "my-site", "--recipe=hugo", "--yes", "-j"])
        sibling = pool.submit(init, target)
        outcomes = [direct.result(), sibling.result()]
    assert sorted(result.returncode for result in outcomes) == [0, 1], outcomes
    data = json.loads(next(result.stdout for result in outcomes if result.returncode == 0))["result"]
    assert data["appName"] == "my-site" and data["directory"] == str(target)
    assert set(data["skippedScaffold"]) == set(expected)
    assert landofile.read_bytes() == data["preview"]["landofile"].encode()
    assert landofile.stat().st_mode & 0o777 == 0o644
    assert data["receipt"]["written"] == [".lando.yml"]
    assert data["receipt"]["created"] == [dict(path=".lando.yml", mode=0o644,
                                               digest=sha256(landofile.read_bytes()).hexdigest())]
    after_init = file_state(target)
    assert {key: value for key, value in after_init.items() if str(key) != ".lando.yml"} == before_init
    repeat = init()
    assert repeat.returncode == 1 and json.loads(repeat.stdout)["error"]["_tag"] == "InitTargetExistsError"
    assert file_state(target) == after_init

    assert run(work, ["create", "hugo", "scripts", "--yes", "-j"]).returncode == 0
    protected = work / ".lando"
    protected.mkdir()
    (work / "scripts").rename(protected / "scripts")
    scripts = protected / "scripts"
    before = file_state(scripts)
    for cwd, destination in ((protected, "scripts"), (scripts, ".")):
        refuse = init(cwd, ["init", destination, "--recipe=hugo", "--yes", "-j"])
        assert refuse.returncode == 1 and not refuse.stderr
        assert json.loads(refuse.stdout)["error"]["_tag"] == "TemplateTargetError"
        assert file_state(scripts) == before
        assert not (scripts / ".lando.yml").exists()
    print("Both protected .lando/scripts init spellings refused without changes")

print("Hugo init preserved the complete starter, refused unsafe inputs and published one Landofile under concurrency")
