#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Exercise native conversion of name layers and an embedded Compose service."""
from __future__ import annotations

import json
import hashlib
import sys
import tempfile
from pathlib import Path
from typing import Final

from .init import snapshot
from .translate_detect import App, check, run

SOURCES: Final = (
    (".lando.base.yml", "name: old-base\n"),
    (".lando.dist.yml", "name: old-dist\n"),
    (".lando.recipe.yml", "name: old-recipe\n"),
    (".lando.yml",
     "name: old-demo\nservices:\n  cache:\n    type: compose\n    services:\n      image: redis:6\n" +
     '      command: redis-server --appendonly "yes" ; echo not-run\n      entrypoint: [entrypoint.sh]\n' +
     "      user: nobody\n    overrides:\n      image: redis:7\n      init: true\n      working_dir: /data\n"),
    (".lando.local.yml", "name: old-local\n"),
)
DELETED: Final = ".lando.recipe.yml"
HEADER: Final = "# yaml-language-server: $schema=https://lando.github.io/v4-preview/schemas/landofile.schema.json\n"
TARGETS: Final = (
    ("base", ".lando.base.yml", f"{HEADER}name: old-base\n"),
    ("dist", ".lando.dist.yml", f"{HEADER}name: old-recipe\n"),
    ("canonical", ".lando.yml",
     f"{HEADER}name: old-demo\nservices:\n  cache:\n    type: compose\n    image: redis:7\n" +
     '    command: [redis-server, --appendonly, "yes"]\n    entrypoint: [entrypoint.sh]\n' +
     "    user: nobody\n    init: true\n    working_dir: /data\n"),
    ("local", ".lando.local.yml", f"{HEADER}name: old-local\n"),
)


def seed(app: Path) -> None:
    app.mkdir()
    for name, content in SOURCES:
        path = app / name
        _ = path.write_text(content)
        path.chmod(0o640)


def committed(app: Path) -> None:
    for _, name, yaml in TARGETS:
        target = app / name
        assert target.read_bytes() == yaml.encode()
        assert target.stat().st_mode & 0o777 == 0o640
    assert not (app / DELETED).exists()
    for name, initial in SOURCES:
        backup = app / backup_name(name, initial)
        assert backup.read_bytes() == initial.encode()
        assert backup.stat().st_mode & 0o777 == 0o600


def backup_name(name: str, initial: str) -> str:
    return f"{name}.bak.{hashlib.sha256(initial.encode()).hexdigest()}"


def verify_write(binaries: tuple[Path, ...], root: Path) -> None:
    observed: tuple[int, bytes, bytes] | None = None
    for index, binary in enumerate(binaries):
        home = root / f"home-write-{index}"
        home.mkdir()
        app = App(root / "app-write", home)
        seed(app.root)
        result = run(binary, app, ("--from", "lando3", "--write"))
        assert result.returncode == 0 and not result.stderr, result
        assert json.loads(result.stdout)["result"]["written"] == sorted(str(app.root / name) for _, name, _ in TARGETS)
        ordered = [entry for entry in SOURCES if entry[0] != DELETED]
        ordered.extend(entry for entry in SOURCES if entry[0] == DELETED)
        assert json.loads(result.stdout)["result"]["backups"] == [
            str(app.root / backup_name(name, initial)) for name, initial in ordered
        ]
        assert json.loads(result.stdout)["result"]["removed"] == [str(app.root / DELETED)]
        committed(app.root)
        assert not list(home.rglob("transaction.json")), result
        actual = (result.returncode, result.stdout, result.stderr)
        if observed is not None:
            assert actual == observed, (actual, observed)
        observed = actual
        for path in app.root.iterdir():
            path.unlink()
        app.root.rmdir()


def refuse_removal_link(binaries: tuple[Path, ...], root: Path) -> None:
    app = App(root / "app-link", root / "home-link")
    app.home.mkdir()
    seed(app.root)
    _ = (app.root / DELETED).rename(app.root / "keep.yml")
    (app.root / DELETED).symlink_to("keep.yml")
    before = snapshot(app.root)
    for binary in binaries:
        rejected = run(binary, app, ("--from", "lando3", "--write"))
        assert rejected.returncode == 1, rejected
        assert json.loads(rejected.stdout)["error"]["_tag"] == "ConfigTranslateError", rejected
        assert DELETED in json.loads(rejected.stdout)["error"]["message"], rejected
        assert snapshot(app.root) == before and not list(app.home.rglob("transaction.json"))


def verify_catalog_versions(binaries: tuple[Path, ...], root: Path) -> None:
    app = App(root / "app-versions", root / "home-versions")
    app.root.mkdir()
    app.home.mkdir()
    landofile = app.root / ".lando.yml"
    source = (
        "name: legacy-cache\n"
        "services:\n"
        "  password: {type: redis:6, password: sandbox-password}\n"
        "  worker: {type: node:23}\n"
        "  patch: {type: redis:7.4, portforward: 16379}\n"
        "plugins : {example: 1}\n"
    )
    expected = (
        f"{HEADER}name: legacy-cache\nservices:\n"
        "  password:\n    type: redis:7\n    creds:\n      password: sandbox-password\n"
        "  worker:\n    type: node:24\n"
        "  patch:\n    type: redis:7\n    ports: [16379:6379]\n"
    )
    _ = landofile.write_text(source)
    landofile.chmod(0o640)
    text = check(binaries, app, ("--from", "lando3", "--format=text"))
    assert text.returncode == 0 and b"sandbox-password" not in text.stdout
    preview = check(binaries, app, ("--from", "lando3"))
    assert preview.returncode == 0 and b"sandbox-password" not in preview.stdout
    assert json.loads(preview.stdout)["result"]["content"] == expected.replace("sandbox-password", "[redacted]")
    diagnostics = (
        ("needs-review", ["services", "password", "type"], {
            "start": {"line": 3, "column": 14}, "end": {"line": 3, "column": 27},
        }),
        ("needs-review", ["services", "patch", "type"], {
            "start": {"line": 5, "column": 11}, "end": {"line": 5, "column": 26},
        }),
        ("rewritten", ["services", "patch", "portforward"], {
            "start": {"line": 5, "column": 28}, "end": {"line": 5, "column": 46},
        }),
        ("dropped", ["plugins"], {
            "start": {"line": 6, "column": 1}, "end": {"line": 6, "column": 23},
        }),
    )
    assert json.loads(preview.stdout)["result"]["diagnostics"][len(diagnostics):] == []
    for index, (kind, key_path, span) in enumerate(diagnostics):
        assert json.loads(preview.stdout)["result"]["diagnostics"][index]["kind"] == kind
        assert json.loads(preview.stdout)["result"]["diagnostics"][index]["keyPath"] == key_path
        assert json.loads(preview.stdout)["result"]["diagnostics"][index]["span"] == span
    receipt = run(binaries[0], app, ("--from", "lando3", "--write"))
    assert receipt.returncode == 0 and b"sandbox-password" not in receipt.stdout
    assert landofile.read_bytes() == expected.encode()
    assert landofile.stat().st_mode & 0o777 == 0o640
    backup = app.root / backup_name(landofile.name, source)
    assert backup.read_bytes() == source.encode() and backup.stat().st_mode & 0o777 == 0o600


def verify_tooling(binaries: tuple[Path, ...], root: Path) -> None:
    app = App(root / "app-tooling", root / "home-tooling")
    app.root.mkdir()
    app.home.mkdir()
    landofile = app.root / ".lando.yml"
    _ = landofile.write_text(
        """name: demo
services:
  db: {type: postgres:15}
tooling:
  check:
    cmd: psql -U postgres
    service: db
  psql:
    service: db
  old: false
"""
    )
    preview = check(binaries, app, ("--from", "lando3"))
    assert preview.returncode == 0, preview
    assert json.loads(preview.stdout)["result"]["content"] == (
        f"{HEADER}name: demo\nservices:\n  db:\n    type: postgres:15\n"
        "    creds:\n      database: database\n      user: postgres\n"
        "    environment:\n      POSTGRES_HOST_AUTH_METHOD: trust\n"
        'tooling:\n  check:\n    cmd: "psql -U postgres"\n    service: db\n    wrapper: true\n'
        "  psql:\n    service: db\n    cmd: psql\n    wrapper: true\n  old: false\n"
    )
    text = check(binaries, app, ("--from", "lando3", "--format=text"))
    assert text.returncode == 0 and b"(.lando.yml:tooling.{check, psql})" in text.stdout


def verify_shell_builder(binaries: tuple[Path, ...], root: Path) -> None:
    app = App(root / "app-builder", root / "home-builder")
    app.root.mkdir()
    app.home.mkdir()
    landofile = app.root / ".lando.yml"
    _ = landofile.write_text(
        """name: shell-demo
services:
  api:
    type: python:3.6
    port: 8000
    ssl: true
    command: ['echo first', 'echo second']
"""
    )
    preview = check(binaries, app, ("--from", "lando3"))
    assert preview.returncode == 0, preview
    assert json.loads(preview.stdout)["result"]["content"] == (
        f"""{HEADER}name: shell-demo
services:
  api:
    type: python:3.11
    port: 8000
    tls:
      cert: true
    command: "echo first && echo second"
"""
    )
    assert check(binaries, app, ("--from", "lando3", "--format=text")).returncode == 0


def verify_php_review(binaries: tuple[Path, ...], root: Path) -> None:
    app = App(root / "app-php", root / "home-php")
    app.root.mkdir()
    app.home.mkdir()
    _ = (app.root / ".lando.yml").write_text(
        "name: legacy-php\nservices:\n  web: {type: php:7.4}\n  cli: {type: php:7.4, via: cli}\n"
    )
    preview = check(binaries, app, ("--from", "lando3"))
    assert preview.returncode == 0, preview
    assert json.loads(preview.stdout)["result"]["diagnostics"][1]["compatibility"] == {
        "_tag": "PhpExtensions", "service": "web", "phpVersion": "8.1", "configured": [],
        "missing": ["apcu", "bz2", "calendar", "exif", "gettext", "imagick", "imap",
                    "ldap", "memcached", "redis", "soap"],
        "uncertain": [], "unavailable": ["oauth"], "appendSelector": "services.web.extensions[+]",
    }
    text = check(binaries, app, ("--from", "lando3", "--format=text"))
    assert text.returncode == 0 and b"(.lando.yml:services.web.type, .lando.yml:services.cli.type)" in text.stdout


def verify(binaries: tuple[Path, ...]) -> None:
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="translate-layers-") as tmp:
        root = Path(tmp)
        app = App(root / "app", root / "home")
        app.home.mkdir()
        seed(app.root)
        preview = check(binaries, app, ("--from", "lando3"))
        assert preview.returncode == 0, preview
        assert json.loads(preview.stdout)["result"]["targets"] == [
            {"layer": layer, "path": str(app.root / name), "content": yaml} for layer, name, yaml in TARGETS
        ]
        assert json.loads(preview.stdout)["result"]["diagnostics"][0]["kind"] == "needs-review"
        assert json.loads(preview.stdout)["result"]["diagnostics"][0]["keyPath"] == ["services", "cache", "services", "command"]
        assert json.loads(preview.stdout)["result"]["deletions"] == [{
            "sourceId": DELETED,
            "reason": "Folded into .lando.dist.yml; the legacy recipe layer is no longer loaded.",
        }]
        text = check(binaries, app, ("--from", "lando3", "--format=text"))
        assert text.returncode == 0, text
        expected = "\n\n".join(f"# {app.root / name}\n{yaml.rstrip()}" for _, name, yaml in TARGETS)
        assert text.stdout.decode().startswith(f"{expected}\n")
        assert text.stdout.decode().endswith(f"\n# deletions: {DELETED}\n")
        verify_write(binaries, root)
        refuse_removal_link(binaries, root)
        verify_catalog_versions(binaries, root)
        verify_tooling(binaries, root)
        verify_shell_builder(binaries, root)
        verify_php_review(binaries, root)
    print("Converted layers, catalog versions and tooling; preserved backup bytes, permissions, and symlink safety")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: python3 -B -m acceptance.oracle.translate_layers NATIVE [REFERENCE]")
    verify(tuple(Path(path).resolve(strict=True) for path in sys.argv[1:]))
