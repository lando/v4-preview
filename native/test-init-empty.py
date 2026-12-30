"""Exercise the bundled empty recipe on private Linux fixtures."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import UUID

ROOT = Path(__file__).resolve().parent
CLI = ROOT / "dist/lando"
ARGS = ["init", ".", "--recipe=empty", "--name=shop", "--yes", "--format=json"]


def run(cwd, args=ARGS, overrides=None):
    return subprocess.run([CLI, *args], cwd=cwd, env={"PATH": "/usr/bin:/bin", **(overrides or {})},
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=10)


def error(result, tag):
    assert result.returncode != 0 and not result.stderr, result
    body = json.loads(result.stdout)
    assert body["ok"] is False and body["error"]["_tag"] == tag, result
    return body["error"]


with tempfile.TemporaryDirectory(dir="/tmp", prefix="lando-empty-") as temp:
    base = Path(temp)
    (base / ".lando.stop").touch()
    site = base / "synthetic app"
    site.mkdir(mode=0o755)
    layer = site / ".lando.yml"
    cases = [
        ARGS[:-1] + ["--json"],
        ARGS + ["--trust"],
        ARGS + ["--dry-run"],
        ARGS + ["--name=other"],
        ["init", ".", "--recipe=./empty", "--yes", "-j"],
    ]
    for args in cases:
        assert run(site, args).returncode != 0 and not list(site.iterdir()), args
    for args, folder in (
        (["init", "--recipe=empty", "--name=shop", "--yes", "-j"], "shop"),
        (["init", "child", "--recipe=empty", "--yes", "-j"], "child"),
    ):
        created = run(site, args)
        assert created.returncode == 0, (args, created.stdout, created.stderr)
        leaf = site / folder / ".lando.yml"
        assert leaf.is_file()
        leaf.unlink()
        (site / folder).rmdir()
    assert run(site, overrides={"LANDO_CONFIG__PLUGINS": "synthetic"}).returncode == 2
    for name in (".lando.local.yml", ".lando.yaml", ".lando.stop", ".LANDO.YML", "keep.txt"):
        leaf = site / name
        leaf.write_bytes(b"preserve\n")
        before = leaf.stat()
        error(run(site), "TemplateTargetError")
        assert set(site.iterdir()) == {leaf} and leaf.stat().st_ino == before.st_ino
        assert leaf.read_bytes() == b"preserve\n"
        leaf.unlink()
    link = site / ".lando.ts"
    link.symlink_to("missing")
    diagnostic = error(run(site), "InitTargetExistsError")
    assert diagnostic["path"] == str(link) and link.is_symlink() and not layer.exists()
    layer.write_bytes(b"name: existing\n")
    yaml_inode = layer.stat().st_ino
    assert error(run(site), "InitTargetExistsError")["path"] == str(layer)
    assert layer.stat().st_ino == yaml_inode and layer.read_bytes() == b"name: existing\n"
    assert link.is_symlink()
    layer.unlink()
    link.unlink()
    os.mkfifo(site / "pipe")
    error(run(site), "TemplateTargetError")
    (site / "pipe").unlink()
    site.chmod(0o775)
    error(run(site), "TemplateTargetError")
    assert not list(site.iterdir())
    site.chmod(0o755)
    for relative in (".lando/scripts", ".lando/private", ".git/private"):
        protected = base / relative
        protected.mkdir(parents=True)
        error(run(protected), "TemplateTargetError")
        assert not list(protected.iterdir())
    for name in ("global", "yes", "Invalid", "a--b"):
        error(run(site, ARGS[:3] + ["--name=" + name] + ARGS[4:]), "TemplateTargetError")
    assert not list(site.iterdir())
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(run, [site, site]))
    assert sorted(item.returncode for item in results) == [0, 1]
    ok = json.loads(next(item.stdout for item in results if item.returncode == 0))["result"]
    assert ok["appName"] == "shop" and ok["directory"] == str(site) and ok["answers"] == {"name": "shop"}
    assert ok["skippedScaffold"] == []
    data = layer.read_bytes()
    checksum = sha256(data).hexdigest()
    assert len(data) == 384 and checksum == "5f6ed2fa35a7ba1a969257df8cc18e56da2911823dbf623b925132bc53475d3b"
    assert data == ok["preview"]["landofile"].encode()
    assert ok["preview"]["outputs"] == [dict(destination=".lando.yml", mode=420,
                                             digest="sha256:" + checksum, bytes=len(data))]
    assert layer.stat().st_mode & 0o777 == 0o644 and set(site.iterdir()) == {layer}
    assert ok["receipt"]["written"] == [".lando.yml"]
    assert ok["receipt"]["created"] == [dict(path=".lando.yml", digest=checksum, mode=420)]
    assert UUID(ok["receipt"]["id"]).version == 4
    inode = layer.stat().st_ino
    assert error(run(site), "InitTargetExistsError")["path"] == str(layer)
    assert layer.stat().st_ino == inode and layer.read_bytes() == data
    default = base / "default-site"
    default.mkdir(mode=0o700)
    inferred = run(default, ["init", "--recipe", "empty", "-y", "-j"])
    assert inferred.returncode == 0 and not inferred.stderr
    assert json.loads(inferred.stdout)["result"]["appName"] == "default-site"
print("Empty init name override, owned-root and protected markers, atomic receipt and collision passed")
