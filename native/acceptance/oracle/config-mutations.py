#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Compare actual config edits against the compiled reference.

   python3 -B native/acceptance/oracle/config-mutations.py NATIVE REFERENCE
"""
from __future__ import annotations

import json
import random
import subprocess
import sys
import tempfile
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Final

REPO: Final = Path(__file__).resolve().parents[3]
GUIDES: Final = (
    "output-streaming/fixtures/clean-output",
    "output-streaming/fixtures/stream-container",
    "memcached/fixtures/memcached-port",
    "memcached/fixtures/memcached-demo",
    "compose-passthrough/fixtures/compose-pull-policy-always-build",
    "compose-passthrough/fixtures/compose-pull-policy-daily",
    "compose-passthrough/fixtures/compose-passthrough-demo",
    "ssh-server/fixtures/ssh-demo",
    "postgres-pgvector/fixtures/pgvector-demo",
    "app-checkpoints/fixtures/shop",
    "nginx/fixtures/nginx-demo",
    "nginx/fixtures/nginx-public",
    "service-logs/fixtures/json-log-line",
    "service-logs/fixtures/select-services",
    "phpmyadmin/fixtures/phpmyadmin-demo",
    "dotnet/fixtures/dotnet-demo",
)
RECIPES: Final = ("empty", "hugo", "node-api", "node-postgres", "astro", "lemp", "wordpress", "laravel")

EXTENSION: Final = """\
# Edit boundaries
x-oracle:
  quoted:
    "dotted.key": original  # keep this comment
    kept: original
  block:
    - first # first comment
    - second
  flow: ['first', "second", third]
  expanded: {red: first, blue: second} # keep this, too
  anchor: &kept first
  alias: *kept
"""


@dataclass(frozen=True, slots=True)
class Run:
    code: int
    stdout: bytes
    stderr: bytes
    files: tuple[tuple[str, int, bytes], ...]


def invoke(binary: Path, argv: tuple[str, ...], project: Path) -> subprocess.CompletedProcess[bytes]:
    """Keep host and network state out of both sides of the comparison."""
    home = project.parent / "home"
    home.mkdir(exist_ok=True)
    env = {"HOME": str(home), "TERM": "dumb", "PATH": "/usr/bin:/bin",
           "LANDO_CONFIG__TELEMETRY__ENABLED": "false", "LANG": "C.UTF-8"}
    # The writer requires an ordinary uid: a user namespace obscures ownership of /tmp.
    prefix = ["unshare", "-cn"] if argv[0] == "init" else []
    return subprocess.run(
        [*prefix, str(binary), *argv, "--format=json"],
        env=env, cwd=project, capture_output=True, stdin=subprocess.DEVNULL, umask=0o077, timeout=25,
        check=False,
    )


def observe(binary: Path, argv: tuple[str, ...], project: Path) -> Run:
    result = invoke(binary, argv, project)
    files = tuple(
        (str(path.relative_to(project)), path.stat().st_mode & 0o777, path.read_bytes())
        for path in sorted(project.rglob("*"))
        if path.is_file()
    )
    return Run(result.returncode, result.stdout, result.stderr, files)


def authored_sources(directory: Path, reference: Path) -> list[tuple[str, bytes]]:
    fixtures = [(guide, (REPO / "docs/guides" / guide / ".lando.yml").read_bytes()) for guide in GUIDES]
    for recipe in RECIPES:
        assert (REPO / "recipes" / recipe / "README.mdx").is_file(), recipe
        parent = directory / recipe
        parent.mkdir()
        run = invoke(reference, ("init", "recipe-fixture", "--recipe", recipe, "--yes"), parent)
        assert run.returncode == 0, (recipe, run.stderr, run.stdout)
        fixtures.append((recipe, (parent / "recipe-fixture/.lando.yml").read_bytes()))
    return fixtures


def commands(editor: Path, choice: str) -> tuple[tuple[str, ...], ...]:
    return (
        ("app:config:set", "name", f"case-{choice}"),
        ("app:config:set", 'x-oracle.quoted["dotted.key"]', f"# {choice}: entry"),
        ("app:config:set", "x-oracle.pending.nested", choice),
        ("app:config:set", "x-oracle.block[2]", choice),
        ("app:config:set", "x-oracle.flow[1]", f"{choice}, next"),
        ("app:config:set", "x-oracle.expanded.new", choice),
        ("app:config:set", "x-oracle.anchor", choice),
        ("app:config:set", "x-oracle.flow[+]", choice),
        ("app:config:unset", "x-oracle.quoted.kept"),
        ("app:config:unset", "x-oracle.block[0]"),
        ("app:config:set", "x-oracle.local", choice, "--local"),
        ("app:config:edit", "--editor", str(editor)),
    )


def check_editor_guards(native: Path, project: Path, editor: Path) -> None:
    """A failed editor validation or stale publication never replaces the Landofile."""
    path = project / ".lando.yml"
    before = b"name: original\n"
    path.write_bytes(before)
    editor.write_text("#!/bin/sh\nprintf 'name: [invalid]\\n' > \"$1\"\n")
    requested = ("app:config:edit", "--editor", str(editor))
    invalid = invoke(native, requested, project)
    assert invalid.returncode == 1 and path.read_bytes() == before, invalid
    assert json.loads(invalid.stdout)["error"]["_tag"] == "LandofileWriteValidationError"

    editor.write_text("#!/bin/sh\nprintf 'name: external\\n' > .lando.yml\nprintf 'name: buffer\\n' > \"$1\"\n")
    stale = invoke(native, requested, project)
    assert stale.returncode == 1 and path.read_bytes() == b"name: external\n", stale
    assert json.loads(stale.stdout)["error"]["_tag"] == "ConfigWriteConflictError"


def main(native: Path, reference: Path) -> int:
    rng = random.Random(9981)
    counts: Counter[str] = Counter()
    with tempfile.TemporaryDirectory(prefix="lando-mutation-") as directory:
        parent = Path(directory)
        root = parent / "app"
        root.mkdir(mode=0o755)
        other = root / "keep.txt"
        other.write_bytes(b"Do not change me.\n")
        editor = parent / "edit"
        editor.write_text("#!/bin/sh\nsed -i 's/  alias: \\*kept/  alias: *kept # editor/' \"$1\"\n")
        editor.chmod(0o700)
        project = root / ".lando.yml"
        local = root / ".lando.local.yml"
        cases = authored_sources(parent, reference)
        for i, (source, data) in enumerate(cases):
            original = data.rstrip(b"\r\n") + b"\n" + EXTENSION.encode()
            if i % 2:
                original = original.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            for argv in commands(editor, f"{rng.randrange(16**8):08x}"):
                def run(binary: Path) -> Run:
                    local.unlink(missing_ok=True)
                    project.write_bytes(original)
                    project.chmod(0o640)
                    return observe(binary, argv, root)

                expected, actual = run(reference), run(native)
                if expected.code != 0:
                    verdict = "reference-refused"
                elif (actual.code, actual.files) != (0, expected.files):
                    verdict = "byte-or-status-difference"
                elif (actual.stdout, actual.stderr) != (expected.stdout, expected.stderr):
                    verdict = "output-difference"
                else:
                    verdict = "equal"
                counts[verdict] += 1
                if verdict != "equal":
                    print(source, " ".join(argv[:2]), verdict, actual.code, expected.code)
        local.unlink(missing_ok=True)
        check_editor_guards(native, root, editor)
    print(dict(counts))
    return int(counts["equal"] + counts["output-difference"] < 200
               or counts["byte-or-status-difference"] > 0 or counts["reference-refused"] > 0)


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True)))
