# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""From native/: python3 -B -m sdk.test.ports dist/lando."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile

from .native_plugins import SDK, Shell


def mailpit(cli: Shell) -> None:
    app = cli.cwd / ".lando.yml"
    config = 'name: maildemo\nx-lando-plugins: ["@outside/mailpit"]\nservices:\n  mail:\n    type: outside-mailpit\n'
    app.write_text(config)
    cli.install(SDK / "ports/mailpit")
    plan = ("plugin:plan", "--full")
    for index, bind in enumerate((":18025", "0.0.0.0:18025", "[::]:18025")):
        app.write_text(config + f'    port: 8025\n    environment: {{MP_UI_BIND_ADDR: "{bind}"}}\n')
        if index == 0:
            cli.refuse("PluginCapabilityError", *plan)
            cli.allow("@outside/mailpit", "MP_UI_BIND_ADDR")
        service = json.loads(cli.run(*plan))["services"]["mail"]
        assert service["environment"]["MP_SMTP_BIND_ADDR"] == "0.0.0.0:8025"
        assert service["environment"]["MP_UI_BIND_ADDR"] == bind
        assert service["healthcheck"]["command"] == ["/mailpit", "readyz"]
        assert [(item["name"], item["port"]) for item in service["endpoints"]] == [("smtp", 8025), ("ui", 18025)]
    for setting in ("port: 8025", 'environment: {MP_SMTP_BIND_ADDR: ":2525"}',
                    'environment: {MP_UI_BIND_ADDR: "localhost:8025"}',
                    'environment: {MP_UI_BIND_ADDR: ":65536"}'):
        app.write_text(config + f"    {setting}\n")
        if "MP_SMTP_BIND_ADDR" in setting:
            cli.allow("@outside/mailpit", "MP_SMTP_BIND_ADDR")
        cli.refuse("PluginDocumentError", *plan)


def bundle_mustache(root: Path) -> Path:
    package = root / "mustache"
    subprocess.run(["sh", SDK / "ports/mustache/bundle.sh", package], check=True, timeout=5)
    return package


def mustache(cli: Shell) -> None:
    (cli.cwd / ".lando.yml").write_text(
        'name: renderdemo\nx-lando-plugins: ["@outside/template-mustache"]\n'
        "services:\n  web: {type: compose, image: 'alpine:3'}\n"
    )
    cli.install(bundle_mustache(cli.cwd.parent))
    template = "[{{env.HOME}}][{{app.name}}] {{#items}}{{.}}{{/items}}"
    for scope, expected in (("landofile", "[/demo][] "), ("recipe", "[][A&B] 12"), ("mount", "[][A&B] 12")):
        context = {"scope": scope, "env": {"HOME": "/demo"}, "vars": {"app": {"name": "A&B"}, "items": [1, 2]}}
        result = cli.run("mustache:render", "--format=json", "--context=" + json.dumps(context), template)
        assert json.loads(result)["result"] == expected
    error = json.loads(cli.run("mustache:render", "--format=json", "name: app\nlist:\n  {{#items}}\n", status=1))
    assert error["error"]["reason"] == "template-compile"


def notify(cli: Shell) -> None:
    app = cli.cwd / ".lando.yml"
    app.write_text(
        'name: policy\nx-lando-plugins: ["@outside/notify-lando", "broken"]\n'
        'services:\n  web: {type: lando, image: "alpine:3", volumes: ["../shared:/shared:ro"]}\n'
    )
    cli.install(SDK / "ports/notify")
    broken = cli.cwd / "broken"
    broken.mkdir()
    (broken / "plugin.json").write_text(json.dumps({
        "api": 3, "name": "broken", "version": "1.0.0", "capabilities": [],
        "entry": "index.js", "commandTerminal": True,
    }))
    # A sibling cannot smuggle an action through a render result or erase a valid event.
    (broken / "index.js").write_text(
        '() => ({notification:{_tag:"notify.desktop",title:"unexpected"},exec:{service:"web",argv:["true"]}})'
    )
    cli.install(broken)
    cli.env["LANDO_NOTIFY_THRESHOLD_MS"] = "0"
    start = ("start", "--format=ndjson")
    event, result = [json.loads(line) for line in cli.run(*start, status=1).splitlines()]
    assert event["_tag"] == "event" and event["event"] == "notify.desktop"
    assert event["payload"]["urgency"] == "failure"
    assert "HostApprovalRequiredError" in event["payload"]["body"]
    assert result["_tag"] == "result" and result["envelope"]["error"]["_tag"] == "HostApprovalRequiredError"
    for enabled, threshold in (("false", "0"), ("true", "3600000")):
        cli.env["LANDO_NOTIFY_ENABLED"] = enabled
        cli.env["LANDO_NOTIFY_THRESHOLD_MS"] = threshold
        assert json.loads(cli.run(*start, status=1)) == result


if __name__ == "__main__":
    for check in (mailpit, mustache, notify):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Outside package {check.__name__} passed")
