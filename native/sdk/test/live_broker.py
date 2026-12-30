# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""From native/ in a disposable engine: python3 -B -m sdk.test.live_broker dist/lando."""

import json
from pathlib import Path
import sys
import tempfile

from .live import App, WEB, disposable_home


def broker(app: App, package: Path) -> None:
    package.mkdir()
    owner = "sequence"
    (package / "plugin.json").write_text(json.dumps({
        "name": owner, "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "commands": [{"id": "sequence:run", "summary": "Record an attempt.", "requests": ["record", "report"]}],
        "requests": [
            {"id": "record", "exec": {"service": "web", "argv": ["touch", "/app/recorded"]}},
            {"id": "report", "read": {"path": "report", "maxBytes": 32}},
        ],
    }))
    (package / "index.js").write_text('() => { throw new Error("after both actions") }')
    digest = json.loads(app.run("plugin:add", package))["digest"]
    try:
        app.grant(owner, digest)
        effects = next(row for row in json.loads(app.run("plugin:list")) if row["name"] == owner)["effects"]
        app.grant(owner, digest, effects[0]["digest"])
        app.run("start", "--trust-project")
        command = ("sequence:run", "--allow-request=record", "--allow-request=report")
        marker = app.directory / "recorded"
        report = app.directory / "report"
        report.write_text("present")
        refused = json.loads(app.run(*command, error="PluginCapabilityError"))["error"]
        assert not marker.exists(), "the first exec ran without the second grant"
        assert refused["effectsStarted"] == 0
        app.grant(owner, digest, effects[1]["digest"])
        report.unlink()
        app.run(*command, error="PluginDocumentError")
        assert not marker.exists(), "the first exec ran with an absent second target"
        report.write_text("present")
        failed = json.loads(app.run(*command, error="PluginExecutionError"))["error"]
        assert marker.exists() and failed["effectsStarted"] == 2
    finally:
        app.run("plugin:remove", owner)


def unavailable(app: App, package: Path) -> None:
    """Observation and cleanup survive loss of the desired plan; execution must not."""
    package.mkdir()
    (package / "plugin.json").write_text(json.dumps({
        "name": "sequence", "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "serviceTypes": [{"id": "guest", "base": "lando", "worker": True,
                          "artifacts": {"default": "docker.io/curlimages/curl:8.12.1"}}],
    }))
    entry = package / "index.js"
    entry.write_text("() => ({defaults:{}})")
    for change, tag in (("revoke", "PluginUntrustedError"), ("remove", "PluginMissingError"),
                        ("damage", "PluginManifestError")):
        linked = change == "damage"
        digest = json.loads(app.run("plugin:link" if linked else "plugin:add", package))["digest"]
        removed = False
        try:
            app.grant("sequence", digest)
            app.run("start", "--trust-project")
            match change:
                case "revoke":
                    app.run("plugin:trust", "revoke", "sequence")
                case "remove":
                    app.run("plugin:remove", "sequence")
                    removed = True
                case "damage":
                    entry.write_bytes(b"\0")
            info = json.loads(app.run("info", "--format=json"))["result"]
            web, = info["services"]
            assert (web["service"], web["status"]) == ("web", "running")
            assert "planned" not in info["fileSync"] and not info["fileSync"]["pendingChange"]
            assert "applied" in info["fileSync"]
            app.run("exec", "--format=json", "web", "--", "id", error=tag)
            assert json.loads(app.run("stop", "--format=json"))["result"]["servicesStopped"] == ["web"]
            refusal = json.loads(app.run("start", error=tag))["error"]
            assert refusal["pluginName"] == "sequence", refusal
            destroyed = json.loads(app.run("destroy", "--keep-data", "--yes", "--format=json"))["result"]
            assert destroyed["servicesDestroyed"] == ["web"] and not destroyed["dataVolumesRemoved"]
            print(f"Live plugin {change} passed")
        finally:
            if not removed:
                app.run("plugin:unlink" if linked else "plugin:remove", "sequence")


if __name__ == "__main__":
    home = disposable_home()
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 -B -m sdk.test.live_broker BINARY")
    # Leave room for the host proxy socket under the engine's data root.
    base = Path(tempfile.mkdtemp(prefix="b", dir=home / "apps"))
    print(base, flush=True)
    config = f"name: {base.name.replace('_', 'x')}\nx-lando-plugins: [sequence]\nservices:\n{WEB}    user: '0:0'\n"
    binary = Path(sys.argv[1]).resolve(strict=True)
    broker(App(binary, base / "app", config), base / "package")
    print("Live plugin broker passed")
    guest = config.replace("type: lando", "type: guest").replace("name: b", "name: g")
    unavailable(App(binary, base / "guest", guest), base / "receiver")
