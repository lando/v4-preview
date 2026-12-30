# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""From native/: python3 -B -m sdk.test.installed_plans dist/lando."""

import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

from .native_plugins import COMMAND, COMPLETION, EXAMPLE, OWNER, SDK, Shell


def activation(cli: Shell) -> None:
    shadow = shutil.copytree(EXAMPLE, cli.cwd / "shadow")
    manifest = shadow / "plugin.json"
    manifest.write_text(manifest.read_text().replace(OWNER, "shadow"))
    cli.run("plugin:link", shadow)
    digest = json.loads(cli.run("plugin:add", EXAMPLE))["digest"]
    trust = ("plugin:trust", OWNER, f"--digest={digest}")
    cli.refuse("PluginUntrustedError", *trust, f"--app={cli.cwd}")
    cli.run(*trust)
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.run(*trust, f"--app={cli.cwd}")
    app = cli.cwd / ".lando.yml"
    original = app.read_text()
    app.write_text(original.replace(f'["{OWNER}"]', f'["shadow", "{OWNER}"]'))
    assert cli.run(COMMAND, "Ada") == "Welcome to the garden, Ada!\n"
    app.write_text(original)
    cli.approve("shadow")
    manifest.unlink()
    assert cli.run(COMMAND, "Ada") == "Welcome to the garden, Ada!\n"
    assert json.loads(cli.run("plugin:plan"))[0]["typeId"] == "garden"

    first = cli.cwd
    cli.cwd = first.parent / "other"
    cli.cwd.mkdir()
    app = cli.cwd / ".lando.yml"
    app.write_text("name: other\nservices:\n  web: {type: compose, image: 'alpine:3'}\n")
    cli.refuse("UnknownCommandError", COMMAND)
    assert COMMAND not in cli.run(*COMPLETION)
    cli.refuse("PluginScopeError", *trust, f"--app={cli.cwd}")
    local = cli.cwd / ".lando.local.yml"
    local.write_text(f'x-lando-plugins: ["{OWNER}"]\n')
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.refuse("PluginScopeError", *trust, f"--app={first}")
    cli.run(*trust, f"--app={cli.cwd}")
    assert COMMAND in cli.run(*COMPLETION)
    local.unlink()
    cli.refuse("UnknownCommandError", COMMAND)
    local.symlink_to(first / ".lando.yml")
    cli.refuse("PluginDocumentError", "plugin:plan")
    local.unlink()
    os.mkfifo(local)
    cli.refuse("PluginDocumentError", "plugin:plan")


def resolver(cli: Shell) -> None:
    root = shutil.copytree(SDK / "resolver", cli.cwd / "resolver")
    shutil.copy(root / ".lando.yml", cli.cwd)
    cli.run("plugin:link", root)
    inspect = ("plugin:plan", "--contributions", "--allow-file=release-web:release.txt")
    cli.refuse("PluginUntrustedError", *inspect)
    cli.approve("@garden/release")
    cli.refuse("PluginCapabilityError", *inspect[:2])
    cli.refuse("PluginCapabilityError", *inspect[:2], "--allow-file=other:release.txt")
    cli.refuse("PluginCapabilityError", *inspect)
    cli.allow("@garden/release", "release.txt")
    release = cli.cwd / "release.txt"
    for content, expected in ((None, "unversioned"), ("", "local"), ("v4\n", "v4")):
        if content is not None:
            release.write_text(content)
        web = json.loads(cli.run(*inspect))["web"]
        assert web["defaults"]["environment"] == {
            "RELEASE": expected, "TARGET": "linux-x64", "LISTEN": "8080",
        }
        assert web["serviceFeatures"][0]["defaults"]["endpoints"][0]["port"] == 8080
    release.unlink()
    release.symlink_to(".lando.yml")
    cli.refuse("PluginDocumentError", *inspect)
    release.unlink()
    for result, tag in (
        ('{plan:{}}', "PluginExecutionError"),
        ('{defaults:{appMount:{target:"/../escape"}}}', "PluginManifestError"),
        ('{defaults:{command:["{{env.HOME}}"]}}', "PluginManifestError"),
    ):
        (root / "index.js").write_text(f"() => ({result})")
        cli.refuse("PluginUntrustedError", *inspect)
        cli.approve("@garden/release")
        cli.refuse("PluginCapabilityError", *inspect)
        cli.allow("@garden/release", "release.txt")
        cli.refuse(tag, *inspect)
    (root / "index.js").unlink()
    missing = json.loads(cli.run("info", "--format=json", status=1))["error"]
    assert (missing["_tag"], missing["pluginName"]) == ("PluginManifestError", "@garden/release")
    cli.run("plugin:unlink", "@garden/release")


def mail(cli: Shell) -> None:
    """The SMTP primary must not steal the HTTP route from the UI."""
    shutil.copy(SDK / "mail/.lando.yml", cli.cwd)
    cli.install(SDK / "mail")
    local = cli.cwd / ".lando.local.yml"
    local.write_text("services:\n  mail:\n    volumes: ['../shared:/shared:ro']\n")
    review = json.loads(cli.run("app:trust", "--format=json"))["result"]
    assert [item["kind"] for item in review["items"]] == ["bind-mount", "plugin-service"]
    detail = "\n".join(review["items"][1]["detail"])
    assert "@garden/mail" in detail and "garden-inbox" in detail and "docker.io/axllent/mailpit:v1.30.1" in detail
    assert "/shared" in detail and "read-only" in detail
    cli.run("app:trust", "revoke")
    local.unlink()
    plan = json.loads(cli.run("plugin:plan", "--full"))
    service = plan["services"]["mail"]
    assert "@lando/sdk/activation" not in plan["extensions"]
    assert service["type"] == service["serviceTypeId"] == service["environment"]["LANDO_SERVICE_TYPE"] == "mailpit"
    tooling = plan["extensions"]["@lando/core/effective-tooling"]
    assert tooling["launcherServices"]["mail"] == {"serviceTypeId": "mailpit"}
    features = service["extensions"]["@lando/core/service-features"]
    assert features["featureIds"][2] == "service-lando.mailpit"
    assert plan["extensions"]["@lando/core/invocation-authority"]["environmentSites"] == []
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
    local.write_text("services:\n  mail: {type: garden-mail}\n")
    standalone = json.loads(cli.run("plugin:plan", "--full"))["services"]["mail"]
    assert standalone["extensions"]["@lando/core/service-features"]["featureIds"][2:4] == ["garden.mail", "garden.ready"]
    for key in ("artifact", "endpoints", "healthcheck", "home"):
        assert standalone[key] == service[key]
    info = json.loads(cli.run("info", "--format=json", status=1))
    assert info["error"]["_tag"] == "ProviderUnavailableError"
    refused = json.loads(cli.run("start", "--dry-run", "--format=json", status=1))["envelope"]
    assert refused["error"]["_tag"] == "HostApprovalRequiredError"
    cli.run("app:trust")
    start = json.loads(cli.run("start", "--dry-run", "--format=json"))["envelope"]["result"]
    assert start["services"] == [{"service": "mail", "action": "unknown"}]
    (cli.cwd / ".lando.local.yml").write_text(
        "services:\n  mail:\n    type: garden-mail\n    environment: {MP_SMTP_BIND_ADDR: custom}\n    command: [serve]\n"
    )
    overridden = json.loads(cli.run("plugin:plan", "--full"))["services"]["mail"]
    assert overridden["environment"]["MP_SMTP_BIND_ADDR"] == "custom"
    assert overridden["command"] == ["serve"]
    cli.run("plugin:trust", "revoke", "@garden/mail")
    cli.refuse("PluginUntrustedError", "info")
    denied = json.loads(cli.run("start", "--dry-run", "--format=json", status=1))["envelope"]
    assert not denied["ok"] and denied["error"]["_tag"] == "PluginUntrustedError"
    assert denied["error"]["pluginName"] == "@garden/mail"


def inherited(cli: Shell) -> None:
    """Exercise a real parent family and a late app edit before publication."""
    root = cli.cwd / "late"
    root.mkdir()
    (root / "plugin.json").write_text(json.dumps({
        "api": 3, "name": "late", "version": "1.0.0", "capabilities": [],
        "serviceTypes": [{"id": "edge", "base": "l337", "extends": "compose", "resolution": {}}],
        "appFeatures": [{
            "id": "late.http", "selectors": {"names": ["web"]},
            "defaults": {"endpoints": [{"name": "late", "protocol": "http", "port": 7000, "primary": True}]},
        }],
    }))
    app = cli.cwd / ".lando.yml"
    app.write_text(
        "name: endpoint-replay\nx-lando-plugins: [late]\nservices:\n"
        "  web: {type: edge, image: 'alpine:3', home: false, ports: ['17000:7000']}\n"
        "  peer: {type: compose, image: 'alpine:3'}\n"
    )
    cli.install(root)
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
    cli.install(SDK / "endpoint-postgres")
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
    original = app.read_text()
    app.write_text(original.replace("${secret:ENDPOINT_DB}", "private-canary"))
    review, = json.loads(cli.run("app:trust", "--format=json"))["result"]["items"]
    assert review["kind"] == "plugin-service" and "CLIENT_PASSWORD" in "\n".join(review["detail"])
    app.write_text(original.replace("${secret:ENDPOINT_DB}", "changed-canary"))
    denied = cli.run("start", "--format=json", status=1)
    assert "changed-canary" not in denied
    error = json.loads(denied.splitlines()[-1])["envelope"]["error"]
    assert error["_tag"] == "HostApprovalRequiredError" and error["items"][0]["changed"], error
    app.write_text(original.replace("ENDPOINT_DB", "bad key"))
    cli.refuse("PluginDocumentError", "plugin:plan", "--full")


def worker_plan(cli: Shell) -> None:
    """A declared project read must reach the admitted plan, not just inspection."""
    shutil.copy(SDK / "resolver/.lando.yml", cli.cwd)
    (cli.cwd / "release.txt").write_text("v4.1\n")
    cli.install(SDK / "resolver")
    cli.refuse("PluginCapabilityError", "plugin:plan", "--full")
    cli.refuse("PluginCapabilityError", "plugin:plan", "--full", "--allow-file=release-web:release.txt")
    layer = cli.cwd / ".lando.local.yml"
    layer.write_text("x-unclaimed: true\n")
    for projection in ("--full", "--contributions"):
        cli.refuse("PluginDocumentError", "plugin:plan", projection, "--allow-file=release-web:release.txt")
    layer.unlink()
    cli.allow("@garden/release", "release.txt")
    plan = json.loads(cli.run("plugin:plan", "--full", "--allow-file=release-web:release.txt"))
    assert plan["services"]["web"]["environment"]["RELEASE"] == "v4.1"
    assert plan["routes"][0]["backend"]["port"] == 8080
    cli.refuse("PluginCapabilityError", "info")
    denied = json.loads(cli.run("start", "--dry-run", "--format=json", status=1))["envelope"]
    assert denied["error"]["_tag"] == "PluginCapabilityError"
    first = cli.cwd
    cli.cwd = first.parent / "second"
    cli.cwd.mkdir()
    shutil.copy(first / ".lando.yml", cli.cwd)
    cli.approve("@garden/release")
    cli.refuse("PluginCapabilityError", "plugin:plan", "--full", "--allow-file=release-web:release.txt")
    cli.cwd = first
    services = "".join(f"  web{i}: {{type: release-web}}\n" for i in range(17))
    (first / ".lando.yml").write_text('name: demo\nx-lando-plugins: ["@garden/release"]\nservices:\n' + services)
    cli.refuse("PluginLimitError", "plugin:plan", "--allow-file=release-web:release.txt")


if __name__ == "__main__":
    for check in (mail, inherited, postgres, worker_plan, resolver, activation):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Installed plan {check.__name__} passed")
