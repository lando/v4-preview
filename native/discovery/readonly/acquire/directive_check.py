"""Compare focused completion inventory against a receipt-bound reference."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import APP, environment, ordinary_linux, snapshot
from cases import cases, slice_cases

PIN = "48d4e918701ed311fcef13826167c09619fdc4f2"
SOURCE_DIGEST = "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"


def inventory(source):
    # Same tracked marker selection as the gate, without unrelated inventory.
    tracked = subprocess.check_output(
        ["git", "ls-tree", "-r", "--name-only", "-z", PIN, "docs/guides"], cwd=source)
    fixtures = {}
    for item in tracked.decode().split("\0"):
        match = re.fullmatch(r"(docs/guides/(?:[^/]+/)?fixtures/[^/]+)/(.+)", item)
        if match:
            fixtures.setdefault(match[1], []).append(match[2])
    assert len(fixtures) == 668
    return {"fixtures": fixtures, "commands": [], "recipes": [], "templates": []}


def exercise(case, binaries, work):
    root = work / case.name
    root.mkdir(parents=True)
    (root / ".lando.stop").touch()
    app = root / "app"
    cwd = app / "nested" if case.nested else app
    cwd.mkdir(parents=True)
    for path, content in case.files.items():
        target = app / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    env = environment(root)
    assert len(case.steps) == 1
    args, expected = case.steps[0]
    before = snapshot(root)
    results = []
    for binary in binaries:
        result = subprocess.run([binary, *shlex.split(args)], cwd=cwd, env=env, input=b"",
                                capture_output=True, timeout=15)
        assert snapshot(root) == before, (case.name, binary)
        results.append((result.returncode, result.stdout, result.stderr))
    assert results[0][0] == expected, (case.name, results[0])
    return case.name, results


def compare(source, binaries, work):
    data = inventory(source)
    with TemporaryDirectory(dir=work) as tmp:
        scratch = Path(tmp)
        archive = subprocess.check_output(["git", "archive", PIN, "docs/guides"], cwd=source)
        subprocess.run(["tar", "-xf", "-", "-C", scratch], input=archive, check=True)
        selected = [case for case in (*cases(data, scratch), *slice_cases(data))
                    if case.name.startswith(("completion/", "marker/", "cursor/", "discovery/"))]
        selected += predicate_cases()
    recovered = []
    mismatches = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        for name, (ref, old, new) in pool.map(lambda case: exercise(case, binaries, work), selected):
            assert old != ref or new == ref, (name, old, new)
            if old != new:
                assert new == ref, (name, old, new)
            if new == ref and old != ref:
                recovered.append(name)
            if new != ref:
                mismatches.append(name)
    assert sum(name.startswith("marker/") for name in recovered) == 59
    assert {"discovery/absent", "discovery/stop", "cursor/multiword"} <= set(recovered)
    print(f"{len(selected)} focused comparisons, {len(recovered)} restored, zero new mismatches")
    print("59 marker regressions and all three functional regressions restored")
    print("Remaining baseline mismatches:", ", ".join(mismatches) or "none")


def predicate_cases():
    from cases import Case
    probe = [("__internal:complete 1 bash 2 lando unknownXYZ", 0)]
    # Nested directories at marker spellings should not count as files.
    return [
        Case("predicate/directory-landofile", probe, {".lando.yml/child": b""}, nested=True),
        Case("predicate/directory-stop", probe, APP | {"nested/.lando.stop/child": b""}, nested=True),
    ]


if __name__ == "__main__":
    if not __debug__ or not ordinary_linux() or len(sys.argv) != 5:
        raise SystemExit("Usage: python3 -B directive_check.py REPO REFERENCE BASELINE CANDIDATE")
    source, reference, baseline, candidate = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    receipt = reference.with_suffix(".source-digest").read_text().splitlines()
    assert receipt[0] == SOURCE_DIGEST
    with reference.open("rb") as stream:
        assert file_digest(stream, "sha256").hexdigest() == receipt[1]
    with TemporaryDirectory(prefix="lando-directive-", dir="/tmp") as temp:
        compare(source, (reference, baseline, candidate), Path(temp))
