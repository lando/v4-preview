"""Release compatibility and per-app selection, run by sdk.test.author."""

import json

from .native_plugins import COMMAND, EXAMPLE, OWNER, SDK, Shell


def pins(cli: Shell) -> None:
    # Captured from 63565f3f1e:native/sdk/example, not regenerated from the current SDK.
    archive = SDK / "test/garden-1.0.0.tgz"
    v1 = json.loads(cli.run("plugin:add", archive))["digest"]
    assert v1 == "889ceae83a73a539a9e70b356ee99ab707c3586555b13a3a18427bad11caf2ea"
    first = cli.cwd
    selection = (first / ".lando.yml").read_text().replace(OWNER, f"{OWNER}@sha256:%s")
    (first / ".lando.yml").write_text(selection % v1)
    cli.approve(OWNER)
    checkout = first / "next"
    checkout.mkdir()
    manifest = checkout / "plugin.json"
    data = json.loads((EXAMPLE / "plugin.json").read_text())
    (checkout / "index.js").write_text('() => ({kind:"result",result:2,text:"v2"})')
    update = ("plugin:update", OWNER, checkout)
    for revision in (1, 2, 4):
        manifest.write_text(json.dumps({**data, "api": revision}))
        cli.refuse("PluginUnsupportedApiError", *update, "--stage")
    manifest.write_text(json.dumps({**data, "version": "2.0.0"}))
    v2 = json.loads(cli.run(*update, "--stage"))["digest"]
    cli.refuse("PluginAlreadyInstalledError", *update, "--stage")
    cli.refuse("PluginWrongKindError", *update)
    row, = json.loads(cli.run("plugin:list"))
    assert [item["digest"] for item in row["releases"]] == [v1, v2]
    trust = ("plugin:trust", OWNER, f"--digest={v2}")
    cli.run(*trust)
    cli.refuse("PluginConcurrentChangeError", *trust, f"--app={first}")
    assert json.loads(cli.run("plugin:plan"))[0]["typeId"] == "garden"

    cli.cwd = first.parent / "second"
    cli.cwd.mkdir()
    app = cli.cwd / ".lando.yml"
    for invalid in ("short", "A" * 64, "g" * 64):
        app.write_text(selection % invalid)
        cli.refuse("PluginDocumentError", "plugin:plan")
    app.write_text(selection % ("0" * 64))
    cli.refuse("PluginConcurrentChangeError", COMMAND)
    app.write_text(selection % v2)
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.run("plugin:add", archive, "--scope=app")
    cli.refuse("PluginConcurrentChangeError", *trust, f"--app={cli.cwd}")
    cli.run("plugin:remove", OWNER, "--scope=app")
    cli.run(*trust, f"--app={cli.cwd}")
    assert cli.run(COMMAND) == "v2\n"

    cli.cwd = first
    assert cli.run(COMMAND, "--lang=fr", "Ada") == "Bienvenue au jardin, Ada !\n"
    (first / ".lando.yml").write_text(selection % v2)
    cli.refuse("PluginUntrustedError", COMMAND)
    cli.run(*trust, f"--app={first}")
    assert cli.run(COMMAND) == "v2\n"
    cli.run("plugin:trust", "revoke", OWNER)
    cli.refuse("PluginUntrustedError", COMMAND)
    (first / ".lando.yml").write_text(selection % v1)
    cli.refuse("PluginUntrustedError", COMMAND)
