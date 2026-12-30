# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# How to run: from native/ in the disposable engine environment:
# python3 -B -m sdk.test.live dist/lando [MAIL_PACKAGE REVIEWED_PLUGIN_DIGEST]
"""Live outside-package acceptance. Retain the apps for inspection after poweroff."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Final

from .author import publish

WEB: Final = """  web:
    type: lando
    image: docker.io/curlimages/curl:8.12.1
    entrypoint: ["/bin/sleep"]
    command: ["infinity"]
"""


def disposable_home() -> Path:
    home = Path.home().resolve(strict=True)
    if home.parts[-5:] != (".local", "opt", "bl", "e", "sdk") or not __debug__:
        sys.exit("Run only in the disposable SDK engine home with assertions enabled.")
    return home


def app_name(root: Path, prefix: str) -> str:
    """Leave room for the host proxy socket under the engine's data root."""
    return prefix + root.name[-8:].replace("_", "x")


class App:
    def __init__(self, binary: Path, directory: Path, document: str) -> None:
        self.binary = binary
        self.directory = directory
        directory.mkdir()
        (directory / ".lando.yml").write_text(document)

    def run(self, *args: str | Path, error: str = "") -> str:
        command = [self.binary, *args]
        if error and "--format=json" not in args:
            command.append("--format=json")
        result = subprocess.run(
            command, cwd=self.directory, capture_output=True, text=True,
            stdin=subprocess.DEVNULL, timeout=120 if args[0] in {"start", "stop", "destroy", "info"} else 6,
        )
        assert "private-canary" not in result.stdout + result.stderr
        if error:
            assert result.returncode != 0, result
            response = json.loads(result.stdout.splitlines()[-1])
            assert response.get("envelope", response)["error"]["_tag"] == error, result
        else:
            assert result.returncode == 0, result
        return result.stdout

    def grant(self, owner: str, digest: str, effect: str = "") -> None:
        grant = ("plugin:trust", owner, f"--digest={digest}")
        if effect:
            self.run(*grant, f"--app={self.directory}", f"--effects={effect}")
        else:
            self.run(*grant)
            self.run(*grant, f"--app={self.directory}")

    def messages(self) -> int:
        return json.loads(self.run("mail:messages"))["total"]


def mailhog(binary: Path, root: Path, release: tuple[Path, str] | None) -> None:
    """Accept any reviewed single-type mail package with seed, mail:messages and mail:flush."""
    name = app_name(root, "m")
    app = App(binary, root / "mail", f"name: {name}\nservices:\n{WEB}")
    seed = app.directory / "bin/seed"
    seed.parent.mkdir()
    seed.write_text(
        '#!/bin/sh\nset -eu\n'
        "printf 'Subject: seed\\r\\n\\r\\nseed\\r\\n' | curl -fsS --mail-from seed@example.org "
        '--mail-rcpt proof@example.org -T - "smtp://$1:1025"\n'
    )
    seed.chmod(0o755)
    package = publish(root / "publisher") if release is None else release[0]
    installed = json.loads(app.run("plugin:add", package))
    owner, digest = installed["name"], installed["digest"]
    try:
        if release is not None and release[1] != digest:
            sys.exit(f"Review {owner} before granting access. Installed digest: {digest}")
        inventory = next(item for item in json.loads(app.run("plugin:list")) if item["name"] == owner)
        service_type, = inventory["services"]
        selection = f'x-lando-plugins: ["{owner}"]\nx-lando-post-start: ["{owner}#seed"]\n'
        (app.directory / ".lando.yml").write_text(
            f'name: {name}\n{selection}services:\n{WEB}  mail: {{type: "{service_type}"}}\n'
        )
        app.run("start", error="PluginUntrustedError")
        app.run("start", "--trust-project", error="PluginUntrustedError")
        app.grant(owner, digest)
        app.run("start", error="PluginCapabilityError")
        row = next(item for item in json.loads(app.run("plugin:list")) if item["name"] == owner)
        task = next(item for item in row["effects"] if item["kind"] == "post-start" and item["subject"] == "seed")
        app.grant(owner, digest, task["digest"])
        tools = json.loads(app.run("plugin:plan", "--full"))["extensions"]["@lando/sdk/tooling"]
        app.grant(owner, digest, tools["mail:messages"]["effect"])
        app.run("start", error="HostApprovalRequiredError")
        app.run("start", "--trust-project")
        assert app.messages() == 1
        app.run("mail:flush", error="PluginCapabilityError")
        app.grant(owner, digest, tools["mail:flush"]["effect"])
        app.run("mail:flush")
        assert app.messages() == 0
        app.run("start")
        assert app.messages() == 1

        other = App(binary, root / "plain", f"name: {app_name(root, 'p')}\nservices:\n{WEB}")
        started = json.loads(other.run("start", "--format=json").splitlines()[-1])["envelope"]["result"]
        assert [service["name"] for service in started["servicesStarted"]] == ["web"]
        other.run("mail:flush", error="UnknownCommandError")

        app.run("plugin:trust", "revoke", owner)
        app.run("start", error="PluginUntrustedError")
        app.run("mail:flush", error="PluginUntrustedError")
        app.grant(owner, digest)
        app.run("mail:flush", error="PluginCapabilityError")
        app.grant(owner, digest, tools["mail:messages"]["effect"])
        assert app.messages() == 1
        app.run("stop")
        app.run("mail:messages", error="PluginExecutionError")
        other.run("stop")
    finally:
        app.run("plugin:remove", owner)


def bounded_command(binary: Path, root: Path) -> None:
    owner = "@outside/inputs"
    (root / "outside").mkdir()
    web = WEB + "    environment: {APP_PASSWORD: private-canary}\n    volumes: ['../outside:/outside:ro']\n"
    app = App(binary, root / "inputs", f'name: {app_name(root, "i")}\nx-lando-plugins: ["{owner}"]\nservices:\n{web}')
    package = root / "commands"
    package.mkdir()
    requests = {
        "report": ["printenv", "APP_PASSWORD"],
        "overflow": ["yes", "flood"],
        "timeout": ["sleep", "10"],
    }
    (package / "plugin.json").write_text(json.dumps({
        "name": owner, "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "commands": [{"id": f"probe:{key}", "summary": "Report a service result.", "requests": [key]} for key in requests],
        "requests": [{"id": key, "exec": {"service": "web", "argv": argv}} for key, argv in requests.items()],
    }))
    source = package / "index.js"
    source.write_text('({inputs}) => ({kind:"result",text:"ok",result:inputs})')
    digest = json.loads(app.run("plugin:link", package))["digest"]
    try:
        app.grant(owner, digest)
        row = next(item for item in json.loads(app.run("plugin:list")) if item["name"] == owner)
        for effect in row["effects"]:
            app.grant(owner, digest, effect["digest"])
        report = ("probe:report", "--allow-request=report")
        app.run(*report, error="PluginExecutionError")
        app.run("start", error="HostApprovalRequiredError")
        app.run("start", "--trust-project")
        app.run("probe:report", error="PluginCapabilityError")
        value = json.loads(app.run(*report, "--format=json"))["result"]["report"]
        assert value["exitCode"] == 0 and "[redacted]" in value["stdout"]
        for key in ("overflow", "timeout"):
            app.run(f"probe:{key}", f"--allow-request={key}", error="PluginLimitError")
        source.write_text(source.read_text() + "\n")
        app.run(*report, error="PluginUntrustedError")
        changed = next(item for item in json.loads(app.run("plugin:list")) if item["name"] == owner)
        app.grant(owner, changed["digest"])
        grant = next(item for item in changed["effects"] if item["subject"] == "probe:report")
        app.grant(owner, changed["digest"], grant["digest"])
        app.run(*report, error="PluginConcurrentChangeError")
        app.run("stop")
    finally:
        app.run("plugin:unlink", owner)


if __name__ == "__main__":
    home = disposable_home()
    if len(sys.argv) not in (2, 4):
        sys.exit("Usage: python3 -B -m sdk.test.live BINARY [MAIL_PACKAGE REVIEWED_PLUGIN_DIGEST]")
    binary = Path(sys.argv[1]).resolve(strict=True)
    release = (Path(sys.argv[2]).resolve(strict=True), sys.argv[3]) if len(sys.argv) == 4 else None
    base = Path(tempfile.mkdtemp(prefix="sdk", dir=home / "apps"))
    mailhog(binary, base, release)
    print(f"Live plugin mailhog passed in {base}")
    bounded_command(binary, base)
    print(f"Live plugin bounded_command passed in {base}")
