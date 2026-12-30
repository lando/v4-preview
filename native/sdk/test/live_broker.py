# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""From native/ in a disposable engine: python3 -B -m sdk.test.live_broker dist/lando."""

import json
from pathlib import Path
import sys
import tempfile

from .live import App, WEB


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


def revoked(app: App, package: Path) -> None:
    """Enable with the lifecycle owner's applied-only lookup."""
    package.mkdir()
    (package / "plugin.json").write_text(json.dumps({
        "name": "sequence", "api": 3, "version": "1.0.0", "capabilities": [], "entry": "index.js",
        "serviceTypes": [{"id": "guest", "base": "lando", "worker": True,
                          "artifacts": {"default": "docker.io/curlimages/curl:8.12.1"}}],
    }))
    (package / "index.js").write_text("() => ({defaults:{}})")
    digest = json.loads(app.run("plugin:add", package))["digest"]
    try:
        app.grant("sequence", digest)
        app.run("start", "--trust-project")
        app.run("plugin:trust", "revoke", "sequence")
        assert json.loads(app.run("stop", "--format=json"))["result"]["servicesStopped"] == ["web"]
        app.run("start", error="PluginUntrustedError")
        app.run("destroy", "--yes", "--format=json")
    finally:
        app.run("plugin:remove", "sequence")


if __name__ == "__main__":
    home = Path.home().resolve(strict=True)
    if home.parent != Path("/tmp/opencode") or not home.name.startswith("bl-eng-") or not __debug__:
        sys.exit("Run only in a disposable managed engine home with assertions enabled.")
    if len(sys.argv) not in (2, 3) or sys.argv[2:] not in ([], ["--revoked"]):
        sys.exit("Usage: python3 -B -m sdk.test.live_broker BINARY [--revoked]")
    base = Path(tempfile.mkdtemp(prefix="broker", dir=home / "apps"))
    print(base, flush=True)
    config = f"name: {base.name.replace('_', 'x')}\nx-lando-plugins: [sequence]\nservices:\n{WEB}    user: '0:0'\n"
    scenario = broker
    if sys.argv[2:]:
        config = config.replace("type: lando", "type: guest")
        scenario = revoked
    scenario(App(Path(sys.argv[1]).resolve(strict=True), base / "app", config), base / "package")
    print(f"Live plugin {scenario.__name__} passed")
