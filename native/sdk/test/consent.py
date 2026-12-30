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
    cli.allow("sequence", "write")
    command = ("sequence:run", "--allow-request=write", "--allow-request=read", "--format=json")
    # Without preflight the first exec would try to open the absent engine.
    refused = json.loads(cli.run(*command, status=2))["error"]
    assert refused["_tag"] == "PluginCapabilityError" and refused["effectsStarted"] == 0, refused
    cli.allow("sequence", "read")
    cli.refuse("PluginDocumentError", *command[:-1])
    (cli.cwd / "report").write_text("ready")
    oversized = json.loads(cli.run(*command, "a" * 33000, status=2))["error"]
    assert oversized["_tag"] == "PluginLimitError" and oversized["effectsStarted"] == 0, oversized


if __name__ == "__main__":
    for check in (preflight,):
        with tempfile.TemporaryDirectory() as tmp:
            check(Shell(Path(tmp), Path(sys.argv[1]).resolve(strict=True)))
            print(f"Plugin consent {check.__name__} passed")
