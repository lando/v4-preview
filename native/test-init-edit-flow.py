"""Compiled empty-init and local-edit comparison inside the private oracle namespace.

Stage this script as /suite/compare.py with native, current and historical
binaries. The supervisor must mount /suite read-only, give PID 1 a fresh
/tmp, drop all capabilities, clear the environment and unshare the network.
"""
import json
import os
import stat
import subprocess
import tempfile
from hashlib import file_digest, sha256
from pathlib import Path
from uuid import UUID

STEPS = [
    ["init", ".", "--recipe=empty", "--name=shop", "--yes", "--format=json"],
    ["app:config", "--format=json"],
    ["app:config", "set", "name", "shop-feature", "--local", "--format=json"],
    ["app:config", "set", "name", "shop-feature", "--local", "--format=json"],
    ["app:config", "get", "name", "--jq", ".result.value"],
    ["app:config", "unset", "name", "--local", "--dry-run", "--format=json"],
    ["app:config", "set", "name", "shop-typo", "--locla", "--format=json"],
    ["app:config:unset", "name", "--local", "--format=json"],
    ["app:config", "get", "name", "--jq", ".result.value"],
]
STATUSES = [0, 0, 0, 0, 0, 0, 2, 0, 0]
REFERENCE_DIGESTS = {
    "current": "e0bde354fc99aef18d69cd13cdb9fef0667f5e5bb04671074132e9fcb7bc772c",
    "historical": "771a463eaafa6ae28bb5ed344ed15c449c209aa76dae7057c460d1e906a9320c",
}
PROFILE = b"touch profile-executed # synthetic-init-profile-canary\n"


def preflight():
    original_env = Path("/proc/self/environ").read_bytes()
    if (not __debug__ or os.getpid() != 1 or Path.cwd() != Path("/suite")
            or original_env not in (b"", b"PWD=/suite\0")):
        raise RuntimeError("Requires the dedicated private oracle supervisor")
    assert set(os.listdir("/")) == {"usr", "lib", "lib64", "proc", "dev", "tmp", "suite"}
    for mount in ("/", "/suite", "/lib/x86_64-linux-gnu"):
        assert os.statvfs(mount).f_flag & os.ST_RDONLY
    assert not os.listdir("/tmp") and os.stat("/tmp").st_dev != os.stat("/").st_dev
    assert [line.split(":")[0].strip() for line in
            Path("/proc/net/dev").read_text().splitlines()[2:]] == ["lo"]
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    status = Path("/proc/self/status").read_text().splitlines()
    assert int(next(line.split()[1] for line in status if line.startswith("CapEff:")), 16) == 0
    for binary, digest in REFERENCE_DIGESTS.items():
        with (Path("/suite") / binary).open("rb") as file:
            assert file_digest(file, "sha256").hexdigest() == digest, binary
    os.umask(0o022)


def file_state(path):
    info = path.lstat()
    assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 4096
    return stat.S_IMODE(info.st_mode), path.read_bytes()


def run(binary, root, profile_enabled, count, umask):
    home = root / "home"
    home.mkdir()
    (root / "tmp").mkdir()
    (root / ".lando.stop").touch()
    app = root / "synthetic app"
    app.mkdir(mode=0o700)
    profile = home / "profile"
    profile.write_bytes(PROFILE)
    profile.chmod(0o600)
    profile_before = profile.stat()
    env = {
        "HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "C", "TZ": "UTC", "NO_COLOR": "1",
        "TMPDIR": str(root / "tmp"), "XDG_CONFIG_HOME": str(home / "xdg"),
        "GIT_CONFIG_GLOBAL": str(home / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1",
        "LANDO_CONFIG__TELEMETRY__ENABLED": "false", "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "plugins"),
        **{f"LANDO_USER_{key}_ROOT": str(home / key.lower()) for key in ("CONF", "DATA", "CACHE")},
    }
    if profile_enabled:
        env["LANDO_SHELL_PROFILE"] = str(profile)
    records = []
    for index, args in enumerate(STEPS[:count]):
        before = {path.name: path.stat() for path in app.iterdir()}
        proc = subprocess.run(
            [f"/suite/{binary}", *args], env=env, cwd=app, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=20, umask=umask,
        )
        assert proc.returncode == STATUSES[index], (binary, index, proc)
        out = proc.stdout
        after = {path.name: file_state(path) for path in app.iterdir()}
        assert profile.stat().st_ino == profile_before.st_ino
        assert profile.stat().st_ctime_ns == profile_before.st_ctime_ns
        assert file_state(profile) == (0o600, PROFILE)
        assert b"synthetic-init-profile-canary" not in out + proc.stderr
        if index == 0:
            uid = json.loads(out)["result"]["receipt"]["id"]
            assert str(UUID(uid)) == uid and UUID(uid).version == 4
            assert out.count(uid.encode()) == 1
            out = out.replace(uid.encode(), b"<UUIDv4>")
        assert set(after) == ({".lando.yml"} if index < 2 else {".lando.yml", ".lando.local.yml"})
        assert after[".lando.yml"][0] == 0o644
        assert sha256(after[".lando.yml"][1]).hexdigest() == (
            "5f6ed2fa35a7ba1a969257df8cc18e56da2911823dbf623b925132bc53475d3b"
        )
        if index:
            canonical = (app / ".lando.yml").stat()
            assert canonical.st_ino == before[".lando.yml"].st_ino
            assert canonical.st_ctime_ns == before[".lando.yml"].st_ctime_ns
        if index in (1, 3, 4, 5, 6, 8):
            for name, old in before.items():
                new = (app / name).stat()
                assert new.st_ino == old.st_ino and new.st_ctime_ns == old.st_ctime_ns
        records.append((proc.returncode, out, proc.stderr, after))
    return records


def compare():
    preflight()
    with tempfile.TemporaryDirectory(dir="/tmp") as temp:
        base = Path(temp)
        root = base / "run"
        results = {}
        for binary, profile, count, mask in (
            ("native", True, 9, 0o022), ("current", True, 9, 0o022),
            ("historical", True, 9, 0o022), ("current", True, 9, 0o077),
            ("native", False, 1, 0o022), ("current", False, 1, 0o022),
        ):
            root.mkdir(mode=0o700)
            results[binary, profile, mask] = run(binary, root, profile, count, mask)
            root.rename(base / f"{binary}-{profile}-{mask:o}")
        for binary in ("native", "current"):
            assert results[binary, True, 0o022][0] == results[binary, False, 0o022][0], binary
        native_records = results["native", True, 0o022]
        for index, (native, private_current) in enumerate(zip(
            native_records, results["current", True, 0o077], strict=True
        )):
            assert native == private_current, (index, native, private_current)
        for reference in ("current", "historical"):
            rows = zip(native_records, results[reference, True, 0o022], strict=True)
            for index, (native, oracle) in enumerate(rows):
                if index < 2:
                    assert oracle == native, (reference, index, oracle, native)
                    continue
                assert oracle[:3] == native[:3], (reference, index, oracle, native)
                oracle_files, native_files = oracle[3], native[3]
                expected = b"name: shop-feature\n" if index < 7 else b""
                assert oracle_files[".lando.local.yml"] == (0o644, expected)
                assert native_files[".lando.local.yml"] == (0o600, expected)
                assert oracle_files[".lando.yml"] == native_files[".lando.yml"]
    assert not os.listdir("/tmp")
    print("9 current exact steps with private reference umask 077 and 2 profile-presence controls. "
          "At umask 022, both references had 2 exact steps and 7 mode mismatches (0644 vs 0600).")


if __name__ == "__main__":
    compare()
