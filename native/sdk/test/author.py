"""Black-box authoring and release checks with no provider on PATH."""

import json
from pathlib import Path
import sys
import tarfile
import tempfile

from .native_plugins import SDK, Shell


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


def release(cli: Shell) -> None:
    """Install a third-party release from outside both apps. No SDK import or JS entry."""
    root = cli.cwd.parent / "publisher"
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
            "defaults": {"tooling": [{"name": "mail:flush", "cmd": flush, "user": "1000", "dir": "/app"}]},
        }],
        "postStart": [{"id": "seed", "exec": seed}],
    }))
    package = root / "mailhog.tgz"
    first = cli.cwd
    web = "  web: {type: compose, image: 'curlimages/curl:8.12.1'}\n"
    (first / ".lando.yml").write_text(
        f'name: first\nx-lando-plugins: ["{owner}"]\nx-lando-post-start: ["{owner}#seed"]\n'
        f"services:\n{web}  mail: {{type: outside-mailhog}}\n"
    )
    with tarfile.open(package, "w:gz", format=tarfile.USTAR_FORMAT) as archive:
        archive.add(manifest, "plugin.json")
    cli.install(package)
    plan = ("plugin:plan", "--full")
    pending = json.loads(cli.run(*plan))
    tasks = "@lando/sdk/post-start"
    tools = "@lando/core/effective-tooling"
    task, = pending["extensions"][tasks]
    assert not task["approved"] and task["exec"] == seed
    cli.allow(owner, "seed")
    desired = json.loads(cli.run(*plan))
    assert desired["services"]["mail"]["artifact"]["ref"] == image
    assert desired["extensions"][tools]["tasks"]["mail:flush"] == {
        "service": "web", "cmd": flush, "user": "1000", "dir": "/app",
    }
    assert desired["extensions"][tasks] == [{**task, "approved": True}]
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
    for check in (author, release):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Native plugin {check.__name__} passed")
