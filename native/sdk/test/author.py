"""Black-box authoring and release checks with no provider on PATH."""

import json
from pathlib import Path
import sys
import tarfile
import tempfile

from .native_plugins import COMMAND, EXAMPLE, SDK, Shell
from .releases import pins


def descriptor(cli: Shell) -> None:
    pkg = cli.cwd / "guest"
    pkg.mkdir()
    manifest = pkg / "plugin.json"
    data = json.loads((EXAMPLE / "plugin.json").read_text())
    (pkg / "index.js").write_text((EXAMPLE / "index.js").read_text())
    local = ("plugin:test", pkg, f"--command={COMMAND}", "--")
    for flag in ("format", "help", "json", "trust-project", "renderer", "no-tail", "allow-request"):
        data["commands"][0]["flags"] = [flag]
        manifest.write_text(json.dumps(data))
        cli.refuse("PluginManifestError", *local, f"--{flag}=fr")
        cli.refuse("PluginManifestError", "plugin:add", pkg)
    manifest.write_text((EXAMPLE / "plugin.json").read_text())
    complete = ("__internal:complete", "1", "bash", "2", "lando", COMMAND, "--la")
    cli.run("plugin:add", pkg)
    assert "--lang=" not in cli.run(*complete)
    cli.approve(data["name"])
    assert json.loads(cli.run(COMMAND, "--help", "--format=json"))["result"]["flags"] == ["lang"]
    assert "--lang=" in cli.run(*complete).splitlines()
    assert "--lang=" not in cli.run("__internal:complete", "1", "bash", "3", "lando", COMMAND, "--lang=fr", "--la")
    for args in (("--lang",), ("--lang=fr", "--lang=en"), ("--unknown=x",)):
        cli.refuse("PluginArgumentsError", *local, *args)
        cli.refuse("PluginArgumentsError", COMMAND, *args)
    assert json.loads(cli.run(*local, "--lang=fr", "Ada"))["text"] == cli.run(COMMAND, "--lang=fr", "Ada").strip()
    assert json.loads(cli.run(*local, "--", "--lang=fr"))["result"]["visitor"] == "--lang=fr"


def outside_package(cli: Shell) -> None:
    for name in ("build", "link", "test", "publish"):
        command = f"meta:plugin:{name}"
        reply = json.loads(cli.run(command, "--format=json", status=1))
        assert reply["command"] == command and not reply["ok"]
        error = reply["error"]
        assert error["_tag"] == "PluginManifestError" and str(cli.cwd) in error["message"]
        issue, = error["issues"]
        assert issue["path"] == [] and "plugin.json" in error["remediation"]
        assert (str(cli.cwd / "plugin.json") if name == "link" else command) in issue["message"]
    (cli.cwd / "plugin.json").symlink_to("absent")
    cli.refuse("PluginStorageError", "meta:plugin:build")


def unlink(cli: Shell) -> None:
    owner = "@garden/tools"
    command = "meta:plugin:unlink"
    cli.install(EXAMPLE)
    cli.refuse("PluginUnlinkNotLinkedError", command, owner, "--yes")
    assert cli.run(COMMAND, "Ada") == "Welcome to the garden, Ada!\n"
    cli.run("plugin:remove", owner)
    cli.install(EXAMPLE, link=True)
    assert json.loads(cli.run(command, "--json")) == ["pluginName", "registryEntry", "action"]
    cli.refuse("PluginManifestError", command, "../outside")
    result = json.loads(cli.run(command, owner, "-y", "--format=json"))["result"]
    assert result == {"pluginName": owner, "registryEntry": str(cli.registry), "action": "removed"}
    assert json.loads(cli.run("plugin:list")) == []
    cli.refuse("PluginUnlinkNotLinkedError", command, owner)
    cli.run("plugin:link", EXAMPLE)
    cli.refuse("PluginUntrustedError", COMMAND)


def publish_preview(cli: Shell) -> None:
    cli.run("plugin:new", "herbs")
    cli.cwd = cli.cwd / "herbs"
    command = "meta:plugin:publish"
    registry = "http://127.0.0.1:4431/"
    preview = (command, "--dry-run", "--format=json")
    cli.env["NPM_CONFIG_USERCONFIG"] = str(cli.home / ".npmrc")
    for flag in ("--tag=bad tag", "--registry=file:///tmp", "--registry=https://private-canary@localhost/"):
        cli.refuse("PluginPublishValidationError", command, "--dry-run", flag)
    assert not list(cli.cwd.glob("*.tgz"))
    result = json.loads(cli.run(*preview, "--registry", registry))["result"]
    assert result["tested"] and result["rebuilt"] and result["registry"] == registry
    archive, = cli.cwd.glob("*.tgz")
    with tarfile.open(archive) as built:
        assert result["packageContents"] == built.getnames() == ["plugin.json", "index.js"]
    assert json.loads(cli.run(*preview, "--no-test", "--registry", registry))["result"]["rebuilt"] is False
    archive.write_text("not a release")
    cli.refuse("PluginStorageError", command, "--dry-run", "--no-test")
    (cli.cwd / "index.js").write_text("() => { throw 'private-canary' }")
    cli.refuse("PluginPublishValidationError", command, "--dry-run")
    assert not cli.registry.exists()


def author(cli: Shell) -> None:
    schema = json.loads(cli.run("plugin:schema"))
    assert schema["properties"]["api"]["const"] == 3
    assert not schema["additionalProperties"]
    assert "exec" in schema["properties"]["postStart"]["items"]["required"]
    help_target = json.loads(cli.run("plugin:test", "--help", "--format=json"))["result"]["target"]
    assert [f["name"] for f in help_target["input"]["flags"] if f["required"]] == ["command"]
    local = ("plugin:test", SDK / "automation", "--command=garden:report")
    inputs = {"release": "v7\n", "project": {"name": "fixture", "services": ["web"]}}
    (cli.cwd / "release.txt").write_text("private-canary")
    cli.refuse("PluginArgumentsError", *local)
    cli.refuse("PluginArgumentsError", *local, "--inputs=" + json.dumps({**inputs, "extra": 1}))
    result = json.loads(cli.run(*local, "--inputs=" + json.dumps(inputs)))
    assert result["result"] == {"name": "fixture", "services": ["web"], "version": "v7"}
    assert not cli.registry.exists()
    app = cli.cwd / ".lando.yml"
    app.write_text(app.read_text().replace("@garden/tools", "@garden/automation"))
    cli.install(SDK / "automation")
    reply = cli.run("__internal:complete", "1", "bash", "2", "lando", "garden:report", "--allow-request=r")
    assert reply.splitlines()[1:] == ["--allow-request=release"]


def typescript_only(cli: Shell) -> None:
    owner = "@outside/ts-plugin"
    metadata = cli.cwd / "package.json"
    metadata.write_text(json.dumps({"name": owner, "main": "index.ts", "scripts": {"install": "private-canary"}}))
    archive = cli.cwd / "release.tgz"
    with tarfile.open(archive, "w:gz", format=tarfile.USTAR_FORMAT) as tar:
        tar.add(metadata, "package/package.json")
    for source in (cli.cwd, archive):
        error = json.loads(cli.run("plugin:add", source, "--format=json", status=1))["error"]
        assert error["_tag"] == "PluginMissingNativeManifestError" and error["pluginName"] == owner
        assert not cli.registry.exists()


def scaffold(cli: Shell) -> None:
    cli.refuse("PluginArgumentsError", "plugin:new", "../escape")
    cli.run("plugin:new", "herbs")
    package = cli.cwd / "herbs"
    cli.refuse("PluginStorageError", "plugin:new", "herbs")
    cli.cwd = package
    test = ("--command=herbs:hello", "--", "Ada")
    assert json.loads(cli.run("meta:plugin:test"))["result"] == "herbs:hello: Hello world"
    assert json.loads(cli.run("meta:plugin:test", *test))["result"] == "herbs:hello: Hello Ada"
    (package / "private.txt").write_text("private-canary")
    release = json.loads(cli.run("meta:plugin:build", "--format=json"))["result"]
    archive = Path(release["path"])
    assert json.loads(cli.run("plugin:build")) == release
    with tarfile.open(archive) as built:
        assert built.getnames() == ["plugin.json", "index.js"]
    assert json.loads(cli.run("plugin:test", archive, *test))["result"] == "herbs:hello: Hello Ada"
    assert json.loads(cli.run("meta:plugin:test", archive, "--", "Ada"))["result"] == "herbs:hello: Hello Ada"
    assert not cli.registry.exists()
    assert json.loads(cli.run("meta:plugin:link"))["digest"] == release["digest"]
    cli.approve("herbs")
    assert cli.run("herbs:hello", "Ada") == "herbs:hello: Hello Ada\n"
    cli.run("plugin:unlink", "herbs")
    archive.write_text("not a release")
    cli.refuse("PluginStorageError", "plugin:build")
    assert archive.read_text() == "not a release"
    manifest = package / "plugin.json"
    manifest.write_text(manifest.read_text().replace("herbs:hello", "private-canary"))
    assert json.loads(cli.run("plugin:build", "--format=json", status=1))["error"]["field"] == "commands"
    manifest.write_text('{\n  "api": "private-canary"\n}')
    failure = json.loads(cli.run("meta:plugin:build", "--format=json", status=1))["error"]
    assert failure["_tag"] == "PluginManifestError" and failure["line"] == 2
    assert archive.exists()


def publish(root: Path) -> Path:
    root.mkdir()
    owner = "@outside/mailhog"
    manifest = root / "plugin.json"
    flush = ["curl", "-fsS", "-X", "DELETE", "http://mail:8025/api/v1/messages"]
    seed = {"service": "web", "argv": ["/app/bin/seed", "mail"]}
    image = "docker.io/mailhog/mailhog:v1.0.1"
    manifest.write_text(json.dumps({
        "name": owner, "api": 3, "version": "1.0.0", "capabilities": [],
        "serviceTypes": [{
            "id": "outside-mailhog", "base": "lando", "port": 1025, "artifacts": {"default": image},
            "resolution": {"defaults": {"endpoints": [
                {"name": "smtp", "protocol": "tcp", "primary": True},
                {"name": "ui", "protocol": "http", "port": 8025},
            ]}},
        }],
        "appFeatures": [{
            "id": "mail.tools", "selectors": {"names": ["web"]},
            "defaults": {"tooling": [
                {"name": "mail:flush", "cmd": flush, "user": "1000", "dir": "/app"},
                {"name": "mail:messages", "cmd": ["curl", "-fsS", "http://mail:8025/api/v2/messages"]},
            ]},
        }],
        "postStart": [{"id": "seed", "exec": seed}],
    }))
    package = root / "mailhog.tgz"
    with tarfile.open(package, "w:gz", format=tarfile.USTAR_FORMAT) as archive:
        archive.add(manifest, "plugin.json")
    return package


def release(cli: Shell) -> None:
    """Install a third-party release from outside both apps. No SDK import or JS entry."""
    root = cli.cwd.parent / "publisher"
    package = publish(root)
    manifest = root / "plugin.json"
    owner = "@outside/mailhog"
    first = cli.cwd
    web = "  web: {type: compose, image: 'curlimages/curl:8.12.1'}\n"
    (first / ".lando.yml").write_text(
        f'name: first\nx-lando-plugins: ["{owner}"]\nx-lando-post-start: ["{owner}#seed"]\n'
        f"services:\n{web}  mail: {{type: outside-mailhog}}\n"
    )
    cli.install(package)
    plan = ("plugin:plan", "--full")
    pending = json.loads(cli.run(*plan))
    tasks = "@lando/sdk/post-start"
    tools = "@lando/core/effective-tooling"
    task, = pending["extensions"][tasks]
    assert not task["approved"] and task["exec"] == {"service": "web", "argv": ["/app/bin/seed", "mail"]}
    cli.allow(owner, "seed")
    desired = json.loads(cli.run(*plan))
    assert desired["services"]["mail"]["artifact"]["ref"] == "docker.io/mailhog/mailhog:v1.0.1"
    flush = ["curl", "-fsS", "-X", "DELETE", "http://mail:8025/api/v1/messages"]
    assert desired["extensions"][tools]["tasks"]["mail:flush"] == {
        "service": "web", "cmd": flush, "user": "1000", "dir": "/app",
    }
    assert desired["extensions"][tasks] == [{**task, "approved": True}]
    tool = desired["extensions"]["@lando/sdk/tooling"]["mail:flush"]
    assert tool["owner"] == owner and tool["exec"] == {"service": "web", "argv": flush}
    cli.refuse("PluginCapabilityError", "mail:flush")
    grant = ("plugin:trust", owner, f"--digest={task['digest']}", f"--app={first}", f"--effects={tool['effect']}")
    cli.run(*grant)
    cli.refuse("PluginArgumentsError", "mail:flush", "extra")
    app = first / ".lando.yml"
    original = app.read_text()
    app.write_text(original.replace("8.12.1", "8.12.0"))
    cli.refuse("PluginCapabilityError", *grant)
    cli.refuse("PluginCapabilityError", "mail:flush")
    assert not json.loads(cli.run(*plan))["extensions"][tasks][0]["approved"]
    app.write_text(original)
    local = first / ".lando.local.yml"
    (first / "selection").write_text(f'x-lando-plugins: ["{owner}"]\n')
    local.symlink_to("selection")
    cli.refuse("PluginDocumentError", *plan)
    local.unlink()
    cli.run("app:trust")
    cli.run("start", "--dry-run", "--format=json")
    cli.cwd = first.parent / "second"
    cli.cwd.mkdir()
    (cli.cwd / ".lando.yml").write_text(f"name: second\nservices:\n{web}")
    other = json.loads(cli.run(*plan))
    assert set(other["services"]) == {"web"}
    assert "mail:flush" not in other["extensions"][tools]["tasks"]
    assert tasks not in other["extensions"]
    cli.cwd = first
    cli.run("plugin:remove", owner)
    cli.install(root, link=True)
    cli.allow(owner, "seed")
    assert json.loads(cli.run(*plan))["extensions"][tasks][0]["approved"]
    manifest.write_text(manifest.read_text() + "\n")
    cli.refuse("PluginUntrustedError", *plan)
    cli.approve(owner)
    changed, = json.loads(cli.run(*plan))["extensions"][tasks]
    assert changed["digest"] != task["digest"] and not changed["approved"]


if __name__ == "__main__":
    for check in (outside_package, unlink, publish_preview, pins, descriptor, author, typescript_only, scaffold, release):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Native plugin {check.__name__} passed")
