# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""From native/: python3 -B -m sdk.test.consent dist/lando."""

import json
from pathlib import Path
import sys
import tempfile

from .native_plugins import Shell


def preflight(cli: Shell) -> None:
    package = cli.cwd / "sequence"
    package.mkdir()
    (cli.cwd / ".lando.yml").write_text(
        "name: demo\nx-lando-plugins: [sequence]\nservices:\n  web: {type: lando, image: 'alpine:3'}\n"
    )
    (package / "plugin.json").write_text(json.dumps({
        "name": "sequence", "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "commands": [{"id": "sequence:run", "summary": "Write a marker.", "requests": ["write", "read"]}],
        "requests": [
            {"id": "write", "exec": {"service": "web", "argv": ["touch", "/app/marker"]}},
            {"id": "read", "read": {"path": "report", "maxBytes": 32}},
        ],
    }))
    (package / "index.js").write_text('() => ({kind:"result",text:"ok",result:true})')
    cli.install(package)
    row, = json.loads(cli.run("plugin:list"))
    write, read = row["effects"]
    assert write["disclosure"] == "stdout-stderr" and read["disclosure"] == "file-contents"
    cli.allow("sequence", "write")
    command = ("sequence:run", "--allow-request=write", "--allow-request=read", "--format=json")
    # Without preflight the first exec would try to open the absent engine.
    refused = json.loads(cli.run(*command, status=1))["error"]
    assert refused["_tag"] == "PluginCapabilityError" and refused["effectsStarted"] == 0, refused
    receipt = cli.run("plugin:trust", "sequence", f"--app={cli.cwd}",
                      f"--digest={row['digest']}", f"--effects={read['digest']}")
    assert json.loads(receipt)["disclosure"] == "file-contents"
    cli.refuse("PluginDocumentError", *command[:-1])
    (cli.cwd / "report").write_text("ready")
    oversized = json.loads(cli.run(*command, "a" * 33000, status=1))["error"]
    assert oversized["_tag"] == "PluginLimitError" and oversized["effectsStarted"] == 0, oversized


def resolver(cli: Shell) -> None:
    """The worker can observe presence without echoing a sensitive value."""
    package = cli.cwd / "listener"
    package.mkdir()
    app = cli.cwd / ".lando.yml"
    app.write_text("name: demo\nx-lando-plugins: [listener]\nservices:\n"
                   "  web: {type: listener, environment: {COLOR: private-canary, OTHER: unseen}}\n")
    manifest = package / "plugin.json"
    manifest.write_text(json.dumps({
        "name": "listener", "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "serviceTypes": [{"id": "listener", "base": "lando", "worker": True, "artifacts": {"default": "alpine:3"}}],
    }))
    (package / "index.js").write_text("""({service,host}) => ({
      defaults:{environment:{
        OBSERVED:service.environment?.COLOR === 'private-canary' ? 'present' :
          service.environment?.COLOR && service.environment.COLOR !== '[redacted]' ? 'unexpected' : 'absent',
        OTHER_INPUT:service.environment?.OTHER || host.home || host.user || host.uid || host.gid ? 'present' : 'absent'
      }}
    })""")
    cli.install(package, link=True)
    inspect = ("plugin:plan", "--contributions")
    private = json.loads(cli.run(*inspect))["web"]["defaults"]["environment"]
    assert private == {"OBSERVED": "absent", "OTHER_INPUT": "absent"}, private
    data = json.loads(manifest.read_text())
    data["serviceTypes"][0]["environmentInputs"] = ["COLOR"]
    manifest.write_text(json.dumps(data))
    cli.approve("listener")
    cli.refuse("PluginCapabilityError", *inspect)
    effect, = json.loads(cli.run("plugin:list"))[0]["effects"]
    assert (effect["disclosure"], effect["service"], effect["request"]["id"]) == ("environment-value", "web", "COLOR")
    cli.allow("listener", "COLOR")
    shared = json.loads(cli.run(*inspect))["web"]["defaults"]["environment"]
    assert shared == {"OBSERVED": "present", "OTHER_INPUT": "absent"}, shared
    original = app.read_text()
    for color in ("{{ services.db.creds.password }}", "{{ services.db.connectionUrl }}", "private-canary@x"):
        app.write_text(original.replace("COLOR: private-canary", f"COLOR: '{color}'") +
                       "  db: {type: postgres:16, creds: {password: 'private-canary@x'}}\n")
        masked = json.loads(cli.run(*inspect))["web"]["defaults"]["environment"]
        assert masked == {"OBSERVED": "absent", "OTHER_INPUT": "absent"}, masked
        plan = json.loads(cli.run("plugin:plan", "--full"))
        assert "[redacted]" in plan["services"]["web"]["environment"]["COLOR"]
        cli.run("app:trust", "--format=json")
    public = original.replace("private-canary", "blue")
    app.write_text(public)
    cli.env["LANDO_PROVIDER"] = "docker"
    assert json.loads(cli.run("plugin:plan", "--full"))["provider"] == "docker"
    app.write_text("provider: lando\n" + public)
    assert json.loads(cli.run("plugin:plan", "--full"))["provider"] == "lando"
    app.write_text(app.read_text() + "  second: {type: listener, environment: {COLOR: private-canary}}\n")
    cli.refuse("PluginCapabilityError", *inspect)


def services(cli: Shell) -> None:
    package = cli.cwd / "matching"
    package.mkdir()
    (package / "plugin.json").write_text(json.dumps({
        "name": "matching", "api": 3, "version": "1.0.0", "capabilities": [],
        "appFeatures": [{"id": "matching.server", "selectors": {"types": ["lando"]},
                         "defaults": {"command": ["serve", "public"]}}],
    }))
    app = cli.cwd / ".lando.yml"
    first = ("name: demo\nx-lando-plugins: [matching]\nservices:\n"
             "  web:\n    type: lando\n    image: alpine:3\n    environment: {COLOR: private-canary}\n")
    app.write_text(first)
    cli.install(package, link=True)
    start = ("start", "--format=json")
    denied = json.loads(cli.run(*start, status=1).splitlines()[-1])["envelope"]["error"]
    assert denied["_tag"] == "HostApprovalRequiredError", denied
    review = ("app:trust", "--format=json")
    web, = json.loads(cli.run(*review))["result"]["items"]
    assert web["kind"] == "plugin-service" and web["path"] == ["services", "web"], web
    detail = "\n".join(web["detail"])
    assert all(term in detail for term in ("matching.server", "alpine:3", "serve", "public", "COLOR")), detail
    # An unchanged service must not be re-requested just because resolvedAt advanced.
    second = "  api:\n    type: lando\n    image: alpine:3\n"
    app.write_text(first + second)
    denied = json.loads(cli.run(*start, status=1).splitlines()[-1])["envelope"]["error"]
    assert denied["_tag"] == "HostApprovalRequiredError", denied
    api, = denied["items"]
    assert api["kind"] == "plugin-service" and api["path"] == ["services", "api"], api
    for change in ("    volumes: ['./data:/data:ro']\n", "    command: [run, new]\n",
                   "    environment: {COLOR: changed}\n", "    user: '1000:1000'\n"):
        app.write_text(first + second)
        cli.run(*review)
        app.write_text(first + second + change)
        error = json.loads(cli.run(*start, status=1).splitlines()[-1])["envelope"]["error"]
        assert error["_tag"] == "HostApprovalRequiredError", error
        item, = [i for i in error["items"] if i["kind"] == "plugin-service"]
        assert item["changed"] and item["path"] == ["services", "api"], item
        if "volumes" in change:
            assert "/data" in "\n".join(item["detail"])
    app.write_text(first + "  worker: {from: web, command: [serve, queue]}\n")
    inherited = json.loads(cli.run(*start, status=1).splitlines()[-1])["envelope"]["error"]
    worker, = inherited["items"]
    assert worker["kind"] == "plugin-service" and worker["path"] == ["services", "worker"], worker
    app.write_text(first)
    cli.run(*review)
    manifest = package / "plugin.json"
    manifest.write_text(manifest.read_text().replace("1.0.0", "1.0.1"))
    cli.approve("matching")
    changed = json.loads(cli.run(*start, status=1).splitlines()[-1])["envelope"]["error"]
    assert changed["_tag"] == "HostApprovalRequiredError" and changed["items"][0]["changed"], changed


if __name__ == "__main__":
    for check in (preflight, resolver, services):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Plugin consent {check.__name__} passed")
