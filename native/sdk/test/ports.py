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

from .doctor_checks import shadow
from .native_plugins import SDK, Shell


def meilisearch(cli: Shell) -> None:
    app = cli.cwd / ".lando.yml"
    config = ('name: myapp\nx-lando-plugins: ["@outside/meilisearch"]\nservices:\n'
              '  search:\n    type: outside-meilisearch:1\n    port: 7701\n')
    app.write_text(config)
    cli.install(SDK / "ports/meilisearch")
    plan = ("plugin:plan", "--full")
    result = json.loads(cli.run(*plan))
    search = result["services"]["search"]
    data, = [mount for mount in search["mounts"] if mount["target"] == "/meili_data"]
    assert data["origin"] == "service" and not data["readOnly"], data
    assert data["store"].endswith("-myapp--search--meilisearch-data"), data
    assert result["routes"][0]["backend"] == {"service": "search", "protocol": "http", "port": 7701}
    assert search["healthcheck"]["command"] == ["sh", "-c", "curl -sf http://localhost:7701/health"]
    assert search["environment"]["MEILI_HTTP_ADDR"] == "0.0.0.0:7701"
    assert search["artifact"]["ref"] == "getmeili/meilisearch:v1.11"
    app.write_text(config + '    environment: {MEILI_HTTP_ADDR: "[::]:07701"}\n')
    cli.refuse("PluginCapabilityError", *plan)
    cli.allow("@outside/meilisearch", "MEILI_HTTP_ADDR")
    assert json.loads(cli.run(*plan))["services"]["search"]["environment"]["MEILI_HTTP_ADDR"] == "[::]:07701"
    for bind in ("0.0.0.0:7702", "127.0.0.1:7701", ":65536"):
        app.write_text(config + f'    environment: {{MEILI_HTTP_ADDR: "{bind}"}}\n')
        cli.refuse("PluginDocumentError", *plan)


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


def php_mail(cli: Shell) -> None:
    app = cli.cwd / ".lando.yml"
    config = ('name: phpapp\nx-lando-plugins: ["@outside/mailpit"]\nservices:\n'
              '  web: {type: "php:8.3"}\n  jobs: {type: "php:8.2"}\n'
              '  inbox:\n    type: outside-mailpit\n    port: 2025\n')
    app.write_text(config)
    cli.install(SDK / "ports/mailpit")
    plan = ("plugin:plan", "--full")
    for setting, senders in (("", {"web", "jobs"}), ("[jobs, jobs]", {"jobs"}), ("false", set()), ("[]", set())):
        app.write_text(config + (f"    mailFrom: {setting}\n" if setting else ""))
        services = json.loads(cli.run(*plan))["services"]
        for name in ("web", "jobs"):
            service = services[name]
            steps = service["extensions"]["@lando/core/service-features"]["buildSteps"]
            wiring = [step for step in steps if step.get("id") == "service-lando.php:mailpit"]
            if name not in senders:
                assert not wiring and not service["dependsOn"]
                continue
            assert service["environment"]["LANDO_MAIL_HOST"] == "inbox"
            assert service["environment"]["LANDO_MAIL_PORT"] == "2025"
            assert service["dependsOn"] == [{"service": "inbox", "condition": "service_started", "required": True}]
            step, = wiring
            assert step["user"] == "root" and step["phase"] == "build"
            assert step["buildKeyInputs"]["mailpit"] == {"host": "inbox", "port": 2025}
            assert step["buildKeyInputs"]["msmtp"]["family"] == "debian-bookworm"
        items = json.loads(cli.run("app:trust", "--format=json"))["result"]["items"]
        assert {item["path"][1] for item in items if item["kind"] == "plugin-service"} == senders | {"inbox"}
    for setting in ("[missing]", "[inbox]", "true"):
        app.write_text(config + f"    mailFrom: {setting}\n")
        cli.refuse("PluginDocumentError", *plan)
    app.write_text(config.replace('type: "php:8.3"', 'type: "php:8.3", image: "local/php:custom"'))
    cli.refuse("PluginDocumentError", *plan)
    app.write_text(app.read_text() + "    mailFrom: [jobs]\n")
    cli.run(*plan)
    alias = config.replace("@outside/mailpit", "@garden/mail").replace("outside-mailpit", "garden-inbox")
    app.write_text(alias.replace('type: "php:8.3"', 'type: "php:8.3", build: {app: "echo ready"}')
                   + "    mailFrom: [web]\n")
    cli.install(SDK / "mail")
    items = json.loads(cli.run("app:trust", "--format=json"))["result"]["items"]
    assert {item["path"][1] for item in items if item["kind"] == "plugin-service"} == {"web", "inbox"}


def invalid_mail_endpoint(cli: Shell) -> None:
    (cli.cwd / ".lando.yml").write_text(
        'name: maildemo\nx-lando-plugins: ["receiver"]\nservices:\n  mail: {type: inbox}\n'
    )
    root = cli.cwd / "package"
    root.mkdir()
    manifest = root / "plugin.json"
    family = {"id": "inbox", "base": "lando", "phpMail": "smtp"}
    package = {"api": 3, "name": "receiver", "version": "1.0.0", "capabilities": []}
    manifest.write_text(json.dumps({**package, "serviceTypes": [{**family, "aliasOf": "mailpit"}]}))
    cli.refuse("PluginManifestError", "plugin:add", root)
    for name, protocol, primary in (("web", "tcp", True), ("smtp", "http", True), ("smtp", "tcp", False)):
        listener = {"name": name, "protocol": protocol, "primary": primary, "port": 2025}
        standalone = {**family, "artifacts": {"default": "example:1"},
                      "resolution": {"defaults": {"endpoints": [listener]}}}
        manifest.write_text(json.dumps({**package, "serviceTypes": [standalone]}))
        cli.install(root)
        cli.refuse("PluginDocumentError", "plugin:plan", "--full")
        cli.run("plugin:remove", "receiver")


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
    init, failed, event, result = [json.loads(line) for line in cli.run(*start, status=1).splitlines()]
    assert (init["event"], failed["event"]) == ("cli-app:start-init", "cli-app:start-error")
    assert event["_tag"] == "event" and event["event"] == "notify.desktop"
    assert event["payload"]["urgency"] == "failure"
    assert "HostApprovalRequiredError" in event["payload"]["body"]
    assert result["_tag"] == "result" and result["envelope"]["error"]["_tag"] == "HostApprovalRequiredError"
    assert cli.run("start", "--format=json", "--jq=.ok", status=1) == "false\n"
    assert json.loads(cli.run("start", "--json=app", status=1)) == result["envelope"]
    yaml = cli.run("start", "--format=yaml", status=1)
    assert yaml.startswith("apiVersion: v4\n") and "notify.desktop" not in yaml
    init, failed, notice, rebuilt = [
        json.loads(line) for line in cli.run("rebuild", "--yes", "--format=json", status=1).splitlines()
    ]
    assert (init["event"], failed["event"]) == ("cli-app:rebuild-init", "cli-app:rebuild-error")
    assert notice["event"] == "notify.desktop" and "app:rebuild" in notice["payload"]["title"]
    assert rebuilt["envelope"]["error"]["_tag"] == "HostApprovalRequiredError"
    for args, tag in (
        (("restart", "--format=json"), "HostApprovalRequiredError"),
        (("destroy", "--format=json"), "CommandConfirmationError"),
        (("start", "--format=json", "--jq=.ok"), "HostApprovalRequiredError"),
        (("start", "--format=yaml"), "HostApprovalRequiredError"),
    ):
        run = subprocess.run([cli.binary, *args, "--renderer=json"], cwd=cli.cwd, env=cli.env,
                             stdin=subprocess.DEVNULL, timeout=5, capture_output=True, text=True)
        assert run.returncode == 1 and "notify.desktop" not in run.stdout, run
        notification = json.loads(run.stderr)
        assert notification["_tag"] == "notify.desktop" and tag in notification["body"], run
        if len(args) == 2 and args[1] == "--format=json":
            assert json.loads(run.stdout)["error"]["_tag"] == tag
    for enabled, threshold in (("false", "0"), ("true", "3600000")):
        cli.env["LANDO_NOTIFY_ENABLED"] = enabled
        cli.env["LANDO_NOTIFY_THRESHOLD_MS"] = threshold
        init, failed, final = map(json.loads, cli.run(*start, status=1).splitlines())
        assert (init["event"], failed["event"]) == ("cli-app:start-init", "cli-app:start-error")
        assert final == result


if __name__ == "__main__":
    for check in (mailpit, php_mail, invalid_mail_endpoint, mustache, notify, meilisearch, shadow):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Outside package {check.__name__} passed")
