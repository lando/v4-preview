"""Linux fresh-process comparison. All paths must point to trusted local artifacts."""
import gzip
import hashlib
from pathlib import Path
import re
import subprocess
import tempfile

WARMUPS = 3
ROUNDS = 50
CASES = (("demo:greet", "Ada"), ("demo:manifest", "provider", "acme"))


def _install(binary, candidate):
    files = {}
    for path in sorted(binary.parent.rglob("*")):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError(f"Unexpected install entry: {path}")
        relative = path.relative_to(binary.parent)
        if path != binary and relative.parts[0] != "licenses":
            raise ValueError(f"Unexpected payload: {path}")
        if path.is_file():
            data = path.read_bytes()
            files[str(relative)] = dict(bytes=len(data), gzip9=len(gzip.compress(data, compresslevel=9, mtime=0)),
                                        sha256=hashlib.sha256(data).hexdigest())
    expected = {binary.name, "licenses/LICENSE", "licenses/UNICODE-LICENSE.txt",
                "licenses/THIRD-PARTY-NOTICES.md"}
    if candidate:
        expected.update({"licenses/QUICKJS-LICENSE", "licenses/QUICKJS-COPYRIGHTS"})
    if set(files) != expected:
        raise ValueError(f"Expected executable and notices in {binary.parent}")
    dynamic = subprocess.check_output(["readelf", "-d", binary], env={"LC_ALL": "C"}, text=True)
    return dict(files=files, needed=re.findall(r"\(NEEDED\).*?\[(.*?)\]", dynamic),
                bytes=sum(f["bytes"] for f in files.values()), gzip9=sum(f["gzip9"] for f in files.values()))


def _stats(values):
    ordered = sorted(values)
    return {f"p{p}": ordered[(p * len(values) - 1) // 100] for p in (50, 95)}


def _case(root, binaries, args):
    sample = root / "sample"
    times = {key: [] for key in binaries}
    rss = {key: [] for key in binaries}
    expected = None
    for i in range(-WARMUPS, ROUNDS):
        for key in (reversed(binaries) if (i + WARMUPS) % 2 else binaries):
            proc = subprocess.run([root / "measure", sample, binaries[key], *args],
                                  cwd=root, env={"HOME": str(root), "LANG": "C"},
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=25)
            if proc.returncode or proc.stderr or not proc.stdout.endswith(b"\n"):
                raise AssertionError((key, args, proc.returncode, proc.stderr[:300]))
            if expected is None:
                expected = proc.stdout
            if proc.stdout != expected:
                raise AssertionError(f"Output mismatch for {key} {args} in round {i}")
            ns, kib = map(int, sample.read_text().split())
            sample.unlink()
            if ns <= 0 or kib < 0:
                raise ValueError((ns, kib))
            if i >= 0:
                times[key].append(ns / 1e6)
                rss[key].append(kib)
    result = {key: dict(ms=_stats(times[key]), peak_kib=_stats(rss[key]) if all(rss[key]) else None)
              for key in binaries}
    result["overhead_ms"] = {p: result["candidate"]["ms"][p] - result["control"]["ms"][p]
                             for p in ("p50", "p95")}
    return result


def measure(control: Path, candidate: Path, launcher: Path) -> dict:
    """Return nearest-rank percentiles and candidate minus control at each percentile."""
    binaries = {"control": control, "candidate": candidate}
    installs = {key: _install(path, key == "candidate") for key, path in binaries.items()}
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        subprocess.run(["cc", "-O2", launcher, "-o", root / "measure"], cwd=root, check=True)
        cases = {" ".join(args): _case(root, binaries, args) for args in CASES}
    return dict(warmups=WARMUPS, rounds=ROUNDS, installs=installs, cases=cases)
