"""Print the pinned lifecycle plan. Only --synthetic executes tests, over pipes."""

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from gate import HERE, REVISION, digest

GUIDES = HERE.parents[1] / "docs/guides"
GUIDE = "tutorial/app-lifecycle.mdx"
FIXTURE = "app-lifecycle/fixtures/app-lifecycle-demo/.lando.yml"


def plan(root=GUIDES):
    pins = {
        GUIDE: "7bd7fa1641f042ab3b4364a358fdd622adf9106773630a030149dcbf03fba1ea",
        FIXTURE: "4f627c435a5c3b6fb15ab72c6c64aba1742ce7de90892f0dac9cc119284852b6",
    }
    for path, expected in pins.items():
        if digest(root / path) != expected:
            raise ValueError(f"Expected {path} from {REVISION}")
    # Preserve the guide runner's assertions verbatim. Never interpret MDX as shell input.
    guide = (root / GUIDE).read_text()
    scenario = guide.split('<Scenario id="real-provider-loop"', 1)[1].split("</Scenario>", 1)[0]
    return {
        "revision": REVISION,
        "sha256": pins,
        "live": {
            "status": "unverified",
            "requires": "Live opt-in, disposable provider, real helper and isolated roots per install",
            "selection": ["app-lifecycle", "real-provider-loop", None],
            "verify": [line.strip() for line in scenario.splitlines() if "<Verify " in line],
            "cleanup": scenario.split("<Cleanup />", 1)[1].split("</Step>", 1)[0].strip(),
        },
        "synthetic": {"status": "not-run"},
    }


def stage_provider(root, destination):
    """Stage tracked source from flat, explicitly declared provider packages only."""
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Expected a local provider workspace")
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "."], cwd=root)
    paths = {Path(name) for name in tracked.decode().split("\0") if name}

    def copy(relative):
        path = root / relative
        if relative not in paths or path.is_symlink() or not path.is_file():
            raise ValueError(f"Missing or unsafe provider input: {relative}")
        (destination / relative).write_bytes(path.read_bytes())

    destination.mkdir()
    copy(Path("workspace.blood"))
    copy(Path("test_fixture.py"))
    # Accept this repository's literal list only. Never evaluate manifest expressions.
    manifest = (destination / "workspace.blood").read_text()
    fields = re.findall(r"\bmembers\s*:\s*\[([^\]]*)\]", manifest)
    if len(fields) != 1:
        raise ValueError("Expected one explicit provider members list")
    members = json.loads("[" + fields[0].rstrip().removesuffix(",") + "]")
    if not all(isinstance(m, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*", m) for m in members):
        raise ValueError("Unsafe provider member")
    if "fixture" not in members or len(set(members)) != len(members):
        raise ValueError("Expected distinct members including fixture")
    for member in members:
        folder = root / member
        if folder.is_symlink() or not folder.is_dir():
            raise ValueError(f"Missing or unsafe provider member: {member}")
        (destination / member).mkdir()
        package = Path(member) / "package.blood"
        copy(package)
        for path in sorted(paths):
            if path.parent == Path(member) and path != package and path.suffix in {".blood", ".c", ".h"}:
                copy(path)
    return members


def synthetic():
    if not subprocess.check_output(["blood", "--version"]).startswith(b"blood 0.0.26 "):
        raise ValueError("Expected Blood 0.0.26")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        source = work / "provider"
        members = stage_provider(HERE.parent / "provider", source)
        subprocess.run(["blood", "--frozen", "check"], cwd=source, stdout=sys.stderr, check=True)
        binary = work / "fixture"
        subprocess.run(
            ["blood", "--frozen", "build", "fixture.main", "--release", "-o", binary],
            cwd=source,
            stdout=sys.stderr,
            check=True,
        )
        if b"libcurl" in subprocess.check_output(["readelf", "-dW", binary]):
            raise ValueError("Unexpected transport linked into pipe fixture")
        suite = source / "test_fixture.py"
        run = subprocess.run(
            [sys.executable, "-I", suite, binary, "-v"],
            cwd=work,
            env={},
            check=False,
            capture_output=True,
            timeout=120,
        )
        sys.stderr.buffer.write(run.stderr)
        passed = re.findall(rb"^(test_\w+) .* \.\.\. ok$", run.stderr, re.MULTILINE)
        expected = re.findall(rb"^    def (test_\w+)\(", suite.read_bytes(), re.MULTILINE)
        ok = run.returncode == 0 and passed and sorted(passed) == sorted(expected)
        return {
            "status": "pass" if ok else "failed",
            "members": members,
            "workspace_sha256": digest(source / "workspace.blood"),
            "fixture_sha256": digest(binary),
            "suite_sha256": digest(suite),
            "passed": [name.decode() for name in passed],
            "expected": len(expected),
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", action="store_true", help="Build and run the provider pipe fixture")
    report = plan()
    if parser.parse_args().synthetic:
        report["synthetic"] = synthetic()
    print(json.dumps(report, indent=2))
    sys.exit(report["synthetic"]["status"] == "failed")
