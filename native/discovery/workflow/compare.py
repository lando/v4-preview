"""Compare a shipping CLI and an isolated generation reader with the unmodified gate."""
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import build, compare, environment, execute, negative_controls, slice_cases, snapshot
from cases import APP


def verify(work, reference, shipping, candidate):
    cases = [case for case in slice_cases({"templates": []}) if case.name.startswith("cache/")]
    assert len(cases) == 7
    for case in cases:
        oracle = execute(case, reference, work, "reference")
        for label, binary in [("shipping", shipping), ("fixture", candidate)]:
            pair = {"reference": oracle, "candidate": execute(case, binary, work)}
            report = compare(case, pair, work)
            print(case.name, label, report["status"], report["changed"])
            assert report["status"] == ("pass" if label == "fixture" else "unimplemented")


def generation_controls(work, candidate):
    root = work / "fixture"
    root.rename(work / "previous")
    root.mkdir(mode=0o700)
    (root / ".lando.stop").touch()
    environment(root)
    app = root / "synthetic app"
    app.mkdir()
    refresh = ("app:cache:refresh", "--format=json")
    task = ("__internal:complete", "1", "bash", "1", "lando", "lin")
    empty = b"lando-completion 1 none\n"

    def run(args, status=0, readonly=True):
        before = snapshot(root)
        result = subprocess.run([candidate, *args], env={}, cwd=app, capture_output=True, timeout=5)
        assert result.returncode == status and not result.stderr, result
        if readonly:
            assert snapshot(root) == before
        return result.stdout

    def frame(payload):
        return b"LDIX\0v1\0" + sha256(payload).hexdigest().encode() + b"\0" + payload

    # Seed independently of case order. Only explicit refresh may write.
    (app / ".lando.yml").write_bytes(APP[".lando.yml"])
    binary = Path(json.loads(run(refresh, readonly=False))["result"]["appCommandCachePath"])
    suffix = sha256(str(app).encode()).hexdigest()[:12]
    base = root / "home/cache/apps"
    assert binary == base / f"demo-{suffix}/commands.bin"
    named = binary.with_name("commands.v1.json")
    tooling = base / f"tooling-{suffix}/commands.v1.json"
    assert all(path.stat().st_mode & 0o777 == 0o600 for path in (binary, named, tooling))
    assert binary.read_bytes() == frame(named.read_bytes()) == frame(tooling.read_bytes())
    assert run(task) == empty + b"lint\n"

    def reject():
        assert run(task) == empty
        assert run(refresh, 1) == b""

    for path in (binary, named, tooling):
        original = path.read_bytes()
        path.unlink()
        assert run(task) == empty
        for bad in (b"LCAC", original[:-1], original + b" ", b"x" * 1048650):
            path.write_bytes(bad)
            reject()
        path.unlink()
        saved = path.with_name("saved")
        saved.write_bytes(original)
        path.symlink_to(saved)
        reject()
        path.unlink()
        saved.rename(path)
        parent = path.parent
        other = parent.with_name("moved")
        parent.rename(other)
        parent.symlink_to(other)
        reject()
        parent.unlink()
        other.rename(parent)
        assert run(task) == empty + b"lint\n"

    original = binary.read_bytes()
    foreign = named.read_bytes().replace(str(app).encode(), b"/another-app")
    for payload in (foreign, b"{}", named.read_bytes() + b" "):
        binary.write_bytes(frame(payload))
        reject()
    binary.write_bytes(original)
    # A source edit invalidates the old generation. Mixing two intact
    # generations after refresh must also lose all app contributions.
    source = app / ".lando.yml"
    source.write_bytes(source.read_bytes().replace(b"lint:", b"lintnew:"))
    assert run(task) == empty
    run(refresh, readonly=False)
    assert run(task) == empty + b"lintnew\n"
    binary.write_bytes(original)
    assert run(task) == empty
    assert run(("app:cache:refresh",), 2) == b""
    print("Generation framing, stale, mixed, foreign, symlink and read-only controls passed")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with Python assertions enabled")
    reference, shipping = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    receipt = reference.with_name("lando.source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as stream:
        assert file_digest(stream, "sha256").hexdigest() == receipt[1]
    with TemporaryDirectory(prefix="lando-cache-", dir="/tmp") as tmp:
        work = Path(tmp)
        candidate = build(work, paired=True)
        verify(work, reference, shipping, candidate)
        old = os.umask(0o077)
        try:
            generation_controls(work, candidate)
            negative_controls(work, candidate)
        finally:
            os.umask(old)
