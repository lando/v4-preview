# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""From native/: python3 -B -m sdk.test.installed_plans dist/lando."""

import json
from pathlib import Path
import shutil
import sys
import tempfile

from .native_plugins import SDK, Shell


def mail(cli: Shell) -> None:
    """The SMTP primary must not steal the HTTP route from the UI."""
    shutil.copy(SDK / "mail/.lando.yml", cli.cwd)
    cli.run("plugin:add", SDK / "mail", "--trust")
    plan = json.loads(cli.run("plugin:plan", "--full"))
    service = plan["services"]["mail"]
    assert service["artifact"] == {"kind": "ref", "ref": "docker.io/axllent/mailpit:v1.30.1"}
    assert service["environment"]["MP_SMTP_BIND_ADDR"] == "0.0.0.0:1025"
    assert service["home"]["target"] == "/root"
    assert service["healthcheck"] == {
        "kind": "command", "command": ["/mailpit", "readyz"], "intervalSeconds": 10,
        "timeoutSeconds": 5, "retries": 5, "startPeriodSeconds": 15,
    }
    assert service["endpoints"] == [
        {"kind": "internal", "name": "smtp", "protocol": "tcp", "port": 1025, "primary": True},
        {"kind": "internal", "name": "ui", "protocol": "http", "port": 8025, "scan": {"path": "/", "okCodes": []}},
    ]
    assert plan["routes"][0]["backend"] == {"service": "mail", "protocol": "http", "port": 8025}


def inherited(cli: Shell) -> None:
    """Exercise a real parent family and a late app edit before publication."""
    root = cli.cwd / "late"
    root.mkdir()
    (root / "plugin.json").write_text(json.dumps({
        "api": 3, "name": "late", "version": "1.0.0", "capabilities": [],
        "serviceTypes": [{"id": "edge", "base": "l337", "extends": "compose", "resolution": {}}],
        "appFeatures": [{
            "id": "late.http", "priority": 100, "selectors": {"names": ["web"]},
            "edits": [{"endpoints": [{"name": "late", "protocol": "http", "port": 7000, "primary": True}]}],
        }],
    }))
    app = cli.cwd / ".lando.yml"
    app.write_text(
        "name: endpoint-replay\nservices:\n"
        "  web: {type: edge, image: 'alpine:3', home: false, ports: ['17000:7000']}\n"
        "  peer: {type: compose, image: 'alpine:3'}\n"
    )
    cli.run("plugin:add", root, "--trust")
    plan = json.loads(cli.run("plugin:plan", "--full"))
    web = plan["services"]["web"]
    assert web["type"] == "compose" and web["serviceTypeId"] == "edge"
    assert web["home"] == {"state": "disabled"}
    assert plan["services"]["peer"]["endpoints"] == []
    assert web["endpoints"] == [
        {"kind": "internal", "protocol": "http", "port": 7000, "name": "late",
         "primary": True, "scan": {"path": "/", "okCodes": []}},
        {"kind": "published", "protocol": "http", "port": 7000, "name": "late",
         "primary": True, "publication": {"hostPort": 17000}, "scan": {"path": "/", "okCodes": []}},
    ]
    assert plan["routes"][0]["backend"] == {"service": "web", "protocol": "http", "port": 7000}
    app.write_text(app.read_text().replace("home: false", "home: {unknown: true}"))
    cli.refuse("PluginDocumentError", "plugin:plan", "--full")


def postgres(cli: Shell) -> None:
    """Late HTTP publication keeps the parent's TCP identity and private credentials."""
    app = cli.cwd / ".lando.yml"
    shutil.copy(SDK / "endpoint-postgres/.lando.yml", app)
    cli.run("plugin:add", SDK / "endpoint-postgres", "--trust")
    plan = json.loads(cli.run("plugin:plan", "--full"))
    web = plan["services"]["web"]
    assert web["type"] == "postgres" and web["serviceTypeId"] == "endpoint-postgres"
    assert web["connection"] == {
        "family": "postgres", "port": 5432,
        "creds": {"user": "app", "database": "app", "password": "[redacted]"},
    }
    assert web["environment"]["CLIENT_PASSWORD"] == "[redacted]"
    assert web["home"] == {"state": "disabled"}
    assert {"kind": "internal", "protocol": "tcp", "name": "web", "port": 5432, "primary": True} in web["endpoints"]
    assert {
        "kind": "published", "protocol": "tcp", "port": 5432, "name": "web", "primary": True,
        "publication": {"hostPort": 15432},
    } in web["endpoints"]
    assert {
        "kind": "published", "protocol": "http", "port": 7000, "name": "late",
        "publication": {"hostPort": 17000}, "scan": {"path": "/", "okCodes": []},
    } in web["endpoints"]
    assert plan["routes"][0]["backend"] == {"service": "web", "protocol": "http", "port": 7000}
    app.write_text(app.read_text().replace("ENDPOINT_DB", "bad key"))
    cli.refuse("PluginDocumentError", "plugin:plan", "--full")


def worker_plan(cli: Shell) -> None:
    """A declared project read must reach the admitted plan, not just inspection."""
    shutil.copy(SDK / "resolver/.lando.yml", cli.cwd)
    (cli.cwd / "release.txt").write_text("v4.1\n")
    cli.run("plugin:add", SDK / "resolver", "--trust")
    cli.refuse("PluginCapabilityError", "plugin:plan", "--full")
    plan = json.loads(cli.run("plugin:plan", "--full", "--allow-file=release-web:release.txt"))
    assert plan["services"]["web"]["environment"]["RELEASE"] == "v4.1"
    assert plan["routes"][0]["backend"]["port"] == 8080


if __name__ == "__main__":
    for check in (mail, inherited, postgres, worker_plan):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Installed plan {check.__name__} passed")
