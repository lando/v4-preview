"""Run only against the pinned, dependency-populated local TypeScript reference."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "acceptance"))
from gate import environment
from cases import APP


def check(work, source):
    reference = source / "core/dist/lando"
    receipt = reference.with_name("lando.source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == receipt[1]
    for name in ("engine/src/cache/command-index.ts", "engine/src/cache/command-index-validation.ts",
                 "engine/src/cache/canonical.ts", "sdk/src/digest/index.ts"):
        assert (source / name).read_bytes() == (HERE.parents[2] / name).read_bytes()
    env = environment(work)
    env["BUN_CONFIG_NO_INSTALL"] = "1"
    app = work / "synthetic app"
    app.mkdir()
    (work / ".lando.stop").touch()
    target = work / "generation.lcac"
    for name in ["codec.blood", "fingerprint.blood", "package.blood"]:
        shutil.copy(HERE / name, work)
    yaml = app / ".lando.yml"
    template = (HERE / "driver.blood.in").read_text()
    (work / "driver.blood").write_text(template.replace("@TARGET@", str(target)).replace("@SOURCE@", str(yaml)))
    for args in [["check"], ["lint"], ["build", "lcac.main", "--release", "-o", "native"]]:
        subprocess.run(["blood", "--frozen", *args], cwd=work, check=True)
    oracle = HERE / "oracle.ts"
    # Resolve the pinned source with its existing offline dependencies.
    for name in ["engine", "node_modules"]:
        (work / name).symlink_to(source / name)
    folder = work / "native-src/discovery"
    folder.mkdir(parents=True)
    shutil.copy(oracle, folder)
    bun = Path(shutil.which("bun"))

    assert subprocess.check_output([bun, "--version"], env=env).strip() == b"1.5.0"

    def model(data, *args):
        return subprocess.check_output([bun, "--no-install", folder / oracle.name, *args],
                                       input=data, cwd=app, env=env, timeout=10)

    def run(action, data=b"", status=0):
        result = subprocess.run([work / "native", action], cwd=app, input=data, env={},
                                timeout=5, capture_output=True)
        assert (result.returncode, result.stderr) == (status, b""), (action, result)
        return result.stdout

    for task in [b"lint", b"lintnew", b"verify"]:
        body = APP[".lando.yml"].replace(b"lint:", task + b":")
        yaml.write_bytes(body)
        # Fixed whole milliseconds for deterministic same-mtime mutations.
        os.utime(yaml, (1700000000, 1700000000))
        if target.exists():
            run("read", status=1)
        reply = subprocess.check_output([reference, "app:cache:refresh", "--format=json"], cwd=app, env=env)
        path = Path(json.loads(reply)["result"]["appCommandCachePath"])
        assert path.resolve().is_relative_to(work)
        raw = path.read_bytes()
        expected = model(raw)
        assert json.loads(run("decode", raw)) == json.loads(expected)
        run("publish", expected)
        assert target.stat().st_mode & 0o777 == 0o600
        assert target.read_bytes() == raw and model(target.read_bytes()) == expected
        assert json.loads(run("read")) == json.loads(expected)
        print(task, len(raw), "bytes matched")
    advanced = json.loads(expected)
    advanced["generated"] += 1
    run("publish", json.dumps(advanced).encode())
    assert target.read_bytes() != raw and target.read_bytes() == model(raw, "advance")
    assert json.loads(model(target.read_bytes())) == advanced
    run("publish", expected)
    yaml.write_bytes(body.replace(b"echo", b"xxxx"))
    os.utime(yaml, (1700000000, 1700000000))
    run("read", status=1)
    run("publish", expected, 1)
    yaml.write_bytes(body)
    os.utime(yaml, (1700000000, 1700000000))
    for name in ("package.json", ".yarnrc.yml", ".lando.lock.yml", ".lando.local.yml", ".lando"):
        extra = app / name
        extra.write_bytes(b"{}")
        run("read", status=1)
        run("publish", expected, 1)
        extra.unlink()
    assert json.loads(run("read")) == json.loads(expected)
    ref = raw.index(b"\xfe\xff\xff\xff") + 4
    count = raw.index(b"services\x01") + 9
    damaged = [
        raw[:ref] + b"\xff" + raw[ref+1:], raw[:count] + b"\xff"*4 + raw[count+4:],
        raw.replace(b"app:verify", b"app:verifx"), b"", raw[:12], b"xxxx" + raw[4:],
        raw[:4] + b"Z" + raw[5:], raw[:12] + b"Z" + raw[13:], raw[:-1], raw + b"!",
        raw.replace(b"Ready", b"Other"), b"x"*1048577,
    ]
    for bad in damaged:
        assert run("decode", bad, 1) == b""
    for change in ({"services": ["web", "web", "db"]}, {"fingerprint": "a"*64}, {"unexpected": 1},
                   {"version": "other"}, {"file": "outside"}, {"content": "0"*64}):
        run("publish", json.dumps(json.loads(expected) | change).encode(), 1)
    run("publish", b"{}", 1)
    assert target.read_bytes() == raw
    print("Independent timestamp encode, 12 decode refusals, 13 publication refusals, 8 stale reads")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Assertions required")
    with TemporaryDirectory(dir="/tmp") as tmp:
        check(Path(tmp), Path(sys.argv[1]).resolve(strict=True))
