"""Exercise the built native CLI with private synthetic roots."""
from contextlib import contextmanager, nullcontext
import ctypes
import errno
import os
from pathlib import Path
from stat import S_IMODE
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import APP, digest, fixture_record, ordinary_linux, seed, snapshot


@contextmanager
def no_open(*paths):
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")
    try:
        for path in paths:
            if libc.inotify_add_watch(fd, os.fsencode(path), 0x20) < 0:  # IN_OPEN
                raise OSError(ctypes.get_errno(), "inotify_add_watch")
        yield
        try:
            events = os.read(fd, 4096)
        except BlockingIOError as exc:
            assert exc.errno == errno.EAGAIN
        else:
            raise AssertionError(f"Denied input opened during completion ({len(events)} event bytes)")
    finally:
        os.close(fd)


def exercise(binary, root):
    app = root / "synthetic app"
    app.mkdir(mode=0o700)
    source = app / ".lando.yml"
    source.write_bytes(APP[".lando.yml"])
    env = {key: str(root / leaf) for key, leaf in [
        ("LANDO_USER_CACHE_ROOT", "cache"), ("LANDO_USER_DATA_ROOT", "data"),
        ("LANDO_USER_CONF_ROOT", "conf"), ("LANDO_SYSTEM_PLUGIN_ROOT", "system")]}
    env["LANDO_CONFIG__TELEMETRY__ENABLED"] = "false"
    cache = Path(env["LANDO_USER_CACHE_ROOT"])
    record = cache / "apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    base = b"lando-completion 1 none\n"

    def complete(profile, expected, word="lin", cwd=app, denied=()):
        before = snapshot(root)
        command = [binary, "__internal:complete", "1", "bash", "1", "lando", word]
        with no_open(*denied) if denied else nullcontext():
            reply = subprocess.run(command, cwd=cwd, env=profile, input=b"",
                                   capture_output=True, timeout=8)
        assert (reply.returncode, reply.stdout, reply.stderr) == (0, base + expected, b""), reply
        assert snapshot(root) == before

    complete(env, b"")
    seed(record, fixture_record(app, env, cache))
    complete(env, b"lint\n")
    complete(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="0"), b"lint\n")
    record.chmod(0o644)
    assert S_IMODE(record.stat().st_mode) == 0o644
    complete(env, b"", denied=(record,))
    record.chmod(0o600)
    assert S_IMODE(record.stat().st_mode) == 0o600
    complete(env, b"lint\n")
    print("Actual CLI refused 0644 without opening the cache payload and accepted restored 0600")
    nested = app / "nested"
    nested.mkdir()
    complete(env, b"lint\n", cwd=nested)
    # Watch the actual files, including when a symlink points at a denied input.
    complete(dict(env, LANDO_UNKNOWN_OVERRIDE="x"), b"", denied=(source, record))
    complete(env | {"A" * 65536: "synthetic"}, b"", denied=(source, record))
    denied = root / "denied.yaml"
    denied.write_bytes(source.read_bytes())
    source.rename(app / "saved")
    source.symlink_to(denied)
    complete(env, b"", denied=(denied, record))
    source.unlink()
    (app / "saved").rename(source)
    complete(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="true"), b"")
    complete({k: v for k, v in env.items() if k != "LANDO_CONFIG__TELEMETRY__ENABLED"}, b"")
    complete(dict(env, LANDO_UNKNOWN_OVERRIDE="x"), b"version\tPrint the Lando version.\n", word="ver")
    valid_record = record.read_bytes()
    record.write_bytes(b"{}")
    complete(env, b"")
    record.write_bytes(valid_record)
    source.write_bytes(source.read_bytes() + b"\n# stale\n")
    complete(env, b"")
    print("14 actual CLI completion checks passed with unchanged fixture trees during invocation")


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux() or len(sys.argv) != 2:
        raise SystemExit("Usage: python3 -B cli_trial.py NATIVE_BINARY as an ordinary Linux user")
    binary = Path(sys.argv[1]).resolve(strict=True)
    with TemporaryDirectory(prefix="lando-cli-trial-", dir="/tmp") as tmp:
        exercise(binary, Path(tmp))
