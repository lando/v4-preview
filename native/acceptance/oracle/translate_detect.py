#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Compare read-only translator discovery against an optional compiled reference."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from .init import cases, snapshot

COMMAND: Final = "app:config:translate"
FIXTURES: Final = Path(__file__).resolve().parents[3] / "plugins/lando3/test/fixtures"
CANONICAL_SUMMARY: Final = "Canonical v4 Landofile YAML decoder and expression-aware encoder."


@dataclass(frozen=True, slots=True)
class App:
    root: Path
    home: Path


def run(binary: Path, app: App, args: tuple[str, ...]) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [binary, COMMAND, "--format=json", *args],
        cwd=app.root, env={"HOME": str(app.home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"},
        capture_output=True, timeout=30,
    )


def check(binaries: tuple[Path, ...], app: App, args: tuple[str, ...]) -> subprocess.CompletedProcess[bytes]:
    before = snapshot(app.root)
    observed = run(binaries[0], app, args)
    for reference in binaries[1:]:
        expected = run(reference, app, args)
        assert (observed.returncode, observed.stdout, observed.stderr) == (
            expected.returncode, expected.stdout, expected.stderr,
        ), (args, observed, expected)
    assert observed.stderr == b"", observed
    assert snapshot(app.root) == before, args
    assert not list(app.home.rglob("transaction.json")), args
    return observed


def verify_refusals(binaries: tuple[Path, ...], app: App) -> None:
    _ = (app.root / "compose.yaml").write_text("services:\n  cache:\n    image: redis:7\n")
    catalog = check(binaries, app, ("--list",))
    assert catalog.returncode == 0, catalog
    assert json.loads(catalog.stdout)["result"]["translators"] == [
        {"id": "lando4", "inputKinds": ["lando4"], "summary": CANONICAL_SUMMARY},
        {"id": "lando3", "inputKinds": ["lando3"], "summary": "Lando 3 Landofile set decoder."},
    ]
    for absolute in (("--detect",), ("--from", "compose", "--file", "compose.yaml"),
                     ("--from", "lando3", "--file", "compose.yaml", "--write")):
        refused = check(binaries, app, absolute)
        assert refused.returncode == 1 and json.loads(refused.stdout)["error"]["_tag"] == "LandofileNotFoundError"

    _ = (app.root / ".lando.yml").write_text('name: demo\nlando: "^4"\n')
    detected = check(binaries, app, ("--detect",))
    assert detected.returncode == 0, detected
    assert json.loads(detected.stdout)["result"]["matches"] == [{
        "translator": "lando4", "confidence": "exact", "sourceIds": [".lando.yml"],
        "summary": CANONICAL_SUMMARY,
    }]
    for args in (("--from", "compose", "--file", "compose.yaml"), ("--to", "lando3"),
                 ("--detect", "--file", "../secret.yml")):
        refused = check(binaries, app, args)
        assert refused.returncode == 1 and json.loads(refused.stdout)["error"]["_tag"] == "ConfigTranslateError"
    _ = (app.root / ".lando.ts").write_text("throw new Error('must never execute');\n")
    conflict = check(binaries, app, ("--detect",))
    assert conflict.returncode == 1 and json.loads(conflict.stdout)["error"]["_tag"] == "LandofileFormConflictError"
    (app.root / ".lando.ts").unlink()
    outside = app.root.parent / "outside.yml"
    _ = outside.write_text("recipe: lamp\n")
    (app.root / "foreign.yml").symlink_to(outside)
    refused_link = check(binaries, app, ("--detect", "--file", "foreign.yml"))
    assert refused_link.returncode == 1 and json.loads(refused_link.stdout)["error"]["_tag"] == "ConfigTranslateError"
    _ = (app.root / ".lando.yml").rename(app.root / "app-content.yml")
    (app.root / ".lando.yml").symlink_to("app-content.yml")
    internal_link = check(binaries, app, ("--detect",))
    assert internal_link.returncode == 0, internal_link
    assert json.loads(internal_link.stdout)["result"]["matches"][0]["sourceIds"] == [".lando.yml"]


@dataclass(frozen=True, slots=True)
class Generated:
    name: str
    body: str
    signals: tuple[str, ...]
    overlays: tuple[tuple[str, str], ...]


def generated_landofiles() -> Iterator[Generated]:
    recipes = sorted({row["recipe"] for row in cases()})
    assert len(recipes) * 4 >= 100
    bodies = (
        ("", (), ()),
        ("services:\n  cache:\n    type: redis:7\n    portforward: true\n", ("service-portforward",), ()),
        ("services:\n  cache:\n    type: compose\n    services:\n      image: redis:7\n" +
         "    overrides:\n      init: true\n", ("nested-services", "service-overrides"), ()),
        ("tooling:\n  sample:\n    cmd:\n      - appserver: echo example\n    options:\n      verbose: {}\n" +
         "events:\n  post-start:\n    - appserver: echo ok\nproxy:\n  appserver:\n    - demo.lndo.site\n" +
         "compose:\n  - compose.yaml\n",
         ("tooling-options", "tooling-service-commands", "compose", "proxy"),
         ((".lando.base.yml", "name: demo-base\n"), (".lando.local.yml", "excludes: [vendor]\n"))),
    )
    for recipe in recipes:
        for index, (body, signals, overlays) in enumerate(bodies):
            yield Generated(f"{recipe}-{index}", f"name: demo\nrecipe: {recipe}\n{body}", signals, overlays)


def generated(binaries: tuple[Path, ...], app: App) -> int:
    count = 0
    _ = (app.root / "compose.yaml").write_text("services:\n  appserver:\n    image: nginx\n")
    for fixture in generated_landofiles():
        _ = (app.root / ".lando.yml").write_text(fixture.body)
        for name, content in fixture.overlays:
            _ = (app.root / name).write_text(content)
        result = check(binaries, app, ("--detect",))
        assert result.returncode == 0, result
        authored = [".lando.base.yml", ".lando.yml", ".lando.local.yml"] if fixture.overlays else [".lando.yml"]
        expected_signals = (*fixture.signals, "recipe-name", *(("excludes",) if fixture.overlays else ()))
        assert json.loads(result.stdout)["result"]["matches"] == [{
            "translator": "lando3",
            "sourceIds": authored,
            "confidence": "exact",
            "summary": f"Lando 3 signals: {', '.join(expected_signals)}.",
        }], result.stdout
        for name, _ in fixture.overlays:
            (app.root / name).unlink()
        count += 1
    return count


def compare_fixtures(binaries: tuple[Path, ...], work: Path) -> int:
    fixtures = sorted({path.parent for path in FIXTURES.rglob(".lando.yml")})
    assert fixtures, FIXTURES

    def compare(indexed: tuple[int, Path]) -> str | None:
        index, source = indexed
        project = work / str(index)
        app = App(project / "app", project / "home")
        _ = shutil.copytree(source, app.root, symlinks=True)
        app.home.mkdir()
        try:
            _ = check(binaries, app, ("--detect",))
        except AssertionError as error:
            return f"{source.relative_to(FIXTURES)}: {error}"
        return None

    with ThreadPoolExecutor(max_workers=6) as workers:
        failures = tuple(error for error in workers.map(compare, enumerate(fixtures)) if error is not None)
    count = len(fixtures)
    assert not failures, f"{count - len(failures)}/{count} fixture detections matched:\n" + "\n".join(failures[:10])
    return count


def main(binaries: tuple[Path, ...]) -> None:
    with tempfile.TemporaryDirectory(prefix="translate-detect-", dir="/tmp/opencode") as folder:
        work = Path(folder)
        home = work / "home"
        home.mkdir()
        refusals = work / "refusals"
        refusals.mkdir()
        verify_refusals(binaries, App(refusals, home))
        app = work / "generated"
        app.mkdir()
        count = generated(binaries, App(app, home))
        if len(binaries) > 1:
            fixtures = compare_fixtures(binaries, work / "fixtures")
            print(f"Detection matched on {fixtures}/{fixtures} v3 fixture directories")
    print(f"Translator discovery and refusal controls passed; detection on {count} generated v3 Landofiles")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: python3 -B -m acceptance.oracle.translate_detect NATIVE [REFERENCE]")
    main(tuple(Path(path).resolve(strict=True) for path in sys.argv[1:]))
