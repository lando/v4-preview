"""Exercise the installed binary with fresh roots and no provider or JS runtime on PATH."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

SDK = Path(__file__).resolve().parents[1]
EXAMPLE = SDK / "example"
OWNER = "@garden/tools"
COMMAND = "garden:greet"
COMPLETION = ("__internal:complete", "1", "bash", "1", "lando", "gard")


class Shell:
    def __init__(self, root: Path, binary: Path) -> None:
        self.binary = binary
        self.home = root / "home"
        self.home.mkdir()
        self.env = {
            **os.environ,
            "HOME": str(self.home),
            "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "system"),
            "LANDO_USER_DATA_ROOT": str(root / "data"),
            "LANDO_USER_CONF_ROOT": str(root / "conf"),
            "LANDO_USER_CACHE_ROOT": str(root / "cache"),
            "LANDO_TELEMETRY": "0",
            "PLUGIN_CANARY": "private-canary",
            "PATH": str(root / "empty-bin"),
        }
        self.cwd = root / "demo"
        self.cwd.mkdir()
        shutil.copy(EXAMPLE / ".lando.yml", self.cwd)
        self.registry = root / "data/plugins/registry-v2.json"

    def run(self, *args: str | Path, status: int = 0) -> str:
        result = subprocess.run(
            [self.binary, *args], cwd=self.cwd, env=self.env,
            timeout=3, capture_output=True, text=True, stdin=subprocess.DEVNULL,
        )
        assert result.returncode == status, (args, result)
        assert "private-canary" not in result.stdout + result.stderr
        assert not result.stderr, (args, result.stderr)
        return result.stdout

    def refuse(self, tag: str, *args: str | Path) -> None:
        reply = json.loads(self.run("--format=json", *args, status=2))
        assert not reply["ok"] and reply["error"]["_tag"] == tag, (args, reply)

    def approve(self, name: str, scope: str = "user") -> None:
        rows = json.loads(self.run("plugin:list"))
        current = next(row for row in rows if row["name"] == name and row["scope"] == scope)
        self.run("plugin:trust", name, f"--scope={scope}", f"--digest={current['digest']}")

    def install(self, path: str | Path, *, link: bool = False) -> None:
        row = json.loads(self.run("plugin:link" if link else "plugin:add", path))
        self.approve(row["name"])


def lifecycle(cli: Shell) -> None:
    assert json.loads(cli.run("plugin:list")) == []
    cli.refuse("PluginRemoteError", "plugin:add", "https://example.invalid/package.tgz")
    cli.refuse("PluginRemoteError", "plugin:add", "npm:@garden/tools")
    cli.refuse("PluginArgumentsError", "plugin:add", EXAMPLE, "--trust", "--typo")
    cli.run("plugin:add", "--help")
    author = json.loads(cli.run("plugin:test", SDK / "template", "--", "Ada"))
    assert author["results"] == {"myweb:hello": "myweb:hello: Hello Ada"}
    assert not cli.registry.exists()
    cli.run("plugin:add", EXAMPLE)
    assert cli.registry.stat().st_mode & 0o777 == 0o600
    cli.refuse("PluginAlreadyInstalledError", "plugin:add", EXAMPLE)
    cli.refuse("PluginArgumentsError", "plugin:trust", OWNER)
    cli.refuse("PluginUntrustedError", COMMAND, "--trust-project")
    cli.refuse("PluginDocumentError", "plugin:plan")
    assert COMMAND not in cli.run(*COMPLETION)
    cli.approve(OWNER)
    assert COMMAND in cli.run("help", "--all")
    assert COMMAND in cli.run("help", COMMAND)
    assert COMMAND in cli.run(*COMPLETION).splitlines()
    assert cli.run(COMMAND, "Ada", "Lovelace") == "Welcome to the garden, Ada Lovelace!\n"
    assert cli.run(COMMAND, "--lang=fr", "Léa") == "Bienvenue au jardin, Léa !\n"
    assert json.loads(cli.run(COMMAND, "Ada", "--format=json"))["result"] == {"visitor": "Ada", "format": "json"}
    cli.refuse("PluginArgumentsError", COMMAND, "--other")
    cli.refuse("PluginArgumentsError", COMMAND, "--lang=en", "--lang=fr")
    assert cli.run(COMMAND, "--", "--help") == "Welcome to the garden, --help!\n"
    services = json.loads(cli.run("plugin:plan", "--format=json"))["result"]
    assert services == [
        {"name": "web", "typeId": "garden", "image": "nginx:alpine", "port": 80},
        {"name": "preview", "typeId": "garden", "image": "nginx:stable", "port": 8080},
    ]
    conf = Path(cli.env["LANDO_USER_CONF_ROOT"])
    conf.mkdir()
    (conf / "config.yml").write_text('disablePlugins: [" @garden/tools "]\n')
    assert json.loads(cli.run("plugin:list")) == []
    assert COMMAND not in cli.run(*COMPLETION)
    cli.refuse("UnknownCommandError", COMMAND)
    cli.refuse("PluginDocumentError", "plugin:plan")
    (conf / "config.yml").unlink()
    cli.run("plugin:trust", "revoke", OWNER)
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.run("plugin:remove", OWNER)
    assert not list(cli.registry.parent.iterdir())


def scopes(cli: Shell) -> None:
    cli.run("plugin:add", EXAMPLE, "--scope=system")
    cli.approve(OWNER, "system")
    cli.install(EXAMPLE)
    cli.refuse("PluginArgumentsError", "plugin:add", EXAMPLE, "--scope=app", "--trust")
    cli.run("plugin:add", EXAMPLE, "--scope=app")
    assert json.loads(cli.run("plugin:list"))[0]["scope"] == "app"
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.approve(OWNER, "app")
    cli.run(COMMAND)
    app = cli.cwd / ".lando/plugins/registry-v2.json"
    original = app.read_bytes()
    app.write_bytes(cli.registry.read_bytes())
    cli.refuse("PluginStorageError", COMMAND)
    app.write_bytes(original)
    app.unlink()
    cli.run("plugin:add", EXAMPLE, "--scope=app")
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.approve(OWNER, "app")
    cli.env["LANDO_CONFIG__DISABLE_PLUGINS"] = json.dumps([OWNER])
    assert json.loads(cli.run("plugin:list")) == []
    cli.refuse("UnknownCommandError", COMMAND)
    del cli.env["LANDO_CONFIG__DISABLE_PLUGINS"]
    for scope, next_scope in (("app", "user"), ("user", "system")):
        cli.run("plugin:remove", OWNER, f"--scope={scope}")
        assert json.loads(cli.run("plugin:list"))[0]["scope"] == next_scope
        cli.run(COMMAND)
    cli.run("plugin:remove", OWNER, "--scope=system")
    assert not any(cli.cwd.parent.rglob("registry-v2.json"))


def archive(cli: Shell) -> None:
    path = cli.cwd / "package.tgz"
    for bad in ("../escape", "/absolute", "package/index.js", "link", ""):
        with tarfile.open(path, "w:gz", format=tarfile.USTAR_FORMAT) as tar:
            for name in ("plugin.json", "index.js"):
                tar.add(EXAMPLE / name, f"package/{name}")
            if bad:
                entry = tarfile.TarInfo(bad)
                if bad == "link":
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "../escape"
                tar.addfile(entry, io.BytesIO())
        if bad:
            cli.refuse("PluginArchiveError", "plugin:add", path)
            assert not cli.registry.exists()
        else:
            cli.install(path)
            path.unlink()
            cli.run(COMMAND)
            cli.run("plugin:remove", OWNER)


def checkout(cli: Shell) -> None:
    root = shutil.copytree(EXAMPLE, cli.cwd / "checkout")
    entry = root / "index.js"
    manifest = root / "plugin.json"
    cli.install("checkout", link=True)
    first = json.loads(cli.run("plugin:list"))[0]
    assert first["trusted"] and first["linked"]
    cli.refuse("PluginWrongKindError", "plugin:remove", OWNER)
    entry.write_text('() => ({kind:"result", text:"changed", result:42})')
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.refuse("PluginDocumentError", "plugin:plan")
    cli.refuse("PluginConcurrentChangeError", "plugin:trust", OWNER, f"--digest={first['digest']}")
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.approve(OWNER)
    assert cli.run(COMMAND) == "changed\n"
    manifest.write_text(manifest.read_text() + "\n")
    cli.refuse("PluginUntrustedError", COMMAND)
    entry.rename(root / "other.js")
    entry.symlink_to("other.js")
    cli.refuse("PluginStorageError", COMMAND)
    cli.run("plugin:unlink", OWNER)
    assert entry.is_symlink() and not cli.registry.exists()
    entry.unlink()
    cli.install(SDK / "template", link=True)
    cli.run("plugin:unlink", "my-plugin")


def worker(cli: Shell) -> None:
    root = shutil.copytree(EXAMPLE, cli.cwd / "guest")
    entry = root / "index.js"
    for source in (
        "not valid JS", "() => ({})", "() => 42", "() => ''", "() => '\\x1b[31m'",
        "() => ({kind:'result',text:'x'.repeat(65535),result:null})",
        "() => ({kind:'result',text:'\\x1b[31m',result:true})",
        "() => ({kind:'result',text:'ok',result:1,extra:0})",
        "() => ({kind:'result',text:'a'.repeat(10000000),result:1})",
        "() => process.env.PLUGIN_CANARY", "() => require('fs')", "() => Math.random()",
        "() => fetch('https://example.invalid')", "() => new Date()",
        "() => { throw new Error('private-canary') }",
    ):
        entry.write_text(source)
        cli.refuse("PluginExecutionError", "plugin:test", root)
    entry.write_text("() => { for (;;) {} }")
    cli.install(root, link=True)
    cli.run(COMMAND, "--help")
    start = time.monotonic()
    cli.refuse("PluginLimitError", COMMAND)
    assert time.monotonic() - start < 2
    cli.run("plugin:unlink", OWNER)
    cli.run("plugin:test", EXAMPLE)


def automation(cli: Shell) -> None:
    source = SDK / "automation"
    cli.install(source)
    report = ("garden:report", "--allow-request=project", "--allow-request=release")
    cli.refuse("PluginCapabilityError", "garden:version", "--allow-request=nginx")
    cli.refuse("PluginCapabilityError", report[0])
    cli.refuse("PluginCapabilityError", report[0], "--", *report[1:])
    cli.refuse("PluginCapabilityError", "plugin:test", source, "--", *report[1:])
    release = cli.cwd / "release.txt"
    release.symlink_to(".lando.yml")
    cli.refuse("PluginDocumentError", *report)
    release.unlink()
    release.write_text("x" * 129)
    cli.refuse("PluginDocumentError", *report)
    release.write_text("password=private-canary")
    assert "[redacted]" in cli.run(*report)
    release.write_text(" \n")
    failed = json.loads(cli.run(*report, "--format=json", status=2))
    assert failed["error"]["reason"] == "empty-release" and failed["error"]["remediation"]
    assert failed["warnings"][0]["message"] == "garden:report failed"
    release.write_text("v4.2\n")
    reply = json.loads(cli.run(*report, "--format=json"))
    assert reply["result"] == {"name": "garden-demo", "services": ["web", "preview"], "version": "v4.2"}
    assert reply["warnings"][0]["message"] == "garden:report completed"
    cli.run("plugin:remove", "@garden/automation")
    release.unlink()


def resolver(cli: Shell) -> None:
    root = shutil.copytree(SDK / "resolver", cli.cwd / "resolver")
    shutil.copy(root / ".lando.yml", cli.cwd)
    cli.run("plugin:link", root)
    inspect = ("plugin:plan", "--contributions", "--allow-file=release-web:release.txt")
    cli.refuse("PluginUntrustedError", *inspect)
    cli.approve("@garden/release")
    cli.refuse("PluginCapabilityError", *inspect[:2])
    cli.refuse("PluginCapabilityError", *inspect[:2], "--allow-file=other:release.txt")
    release = cli.cwd / "release.txt"
    for content, expected in ((None, "unversioned"), ("", "local"), ("v4\n", "v4")):
        if content is not None:
            release.write_text(content)
        web = json.loads(cli.run(*inspect))["web"]
        assert web["defaults"]["environment"] == {
            "RELEASE": expected, "TARGET": "linux-x64", "LISTEN": "8080",
        }
        assert web["serviceFeatures"][0]["edits"][0]["endpoints"][0]["port"] == 8080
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
        cli.refuse(tag, *inspect)
    cli.run("plugin:unlink", "@garden/release")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        shell = Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True))
        for check in (lifecycle, scopes, archive, checkout, worker, automation, resolver):
            check(shell)
            print(f"Native plugin {check.__name__} passed")
