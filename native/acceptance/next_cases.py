"""Authored selectors, strict decoding, bundled renderers and installed plugin help."""

import json
import shlex
from pathlib import Path

from cases import Case

SELECTORS = {
    "sequence": ("tooling.test.cmds", ["echo first", "echo second"]),
    "index": ("tooling.test.cmds[1]", "echo second"),
    "quoted": ('tooling["2fa"].cmd', "echo two-factor"),
    "numeric-key": ('services.web.environment["0"]', "zero-key"),
    "absent": ("missing", None),
    "out-of-range": ("tooling.test.cmds[9]", None),
}

# Both sides of each validation boundary in native/config/strict-cases.ts.
STRICT = {
    "cron": (
        "services:\n  app:\n    schedule: [{{name: demo, every: '{}', run: test}}]",
        "*/15 * * * *",
        "99 * * * *",
    ),
    "git": (
        "services:\n  app:\n    build: {{artifact: {{run: test, sources: [{{git: '{}', path: /srv/app}}]}}}}",
        "/srv/repo",
        "../repo",
    ),
    "probe": (
        "services:\n  app:\n    healthcheck: {{kind: http, url: '{}'}}",
        "https://example.test/ready",
        "https://example.test:65536/ready",
    ),
    "docs": (
        "tooling:\n  demo:\n    cmd: test\n    deprecated: {{since: '1.0.0', note: old, docsUrl: '{}'}}",
        "http://example.test/docs",
        "file:///tmp/docs",
    ),
    "version": ("lando: '{}'", ">=4.1 <5", "not a range"),
}


def next_cases(data, source):
    guide = source / "docs/guides/your-landofile/fixtures/selector-quoted-key/.lando.yml"
    document = guide.read_bytes()
    for layer in ("merged", "raw"):
        for key, (path, _) in SELECTORS.items():
            contract = f"selector/{layer}/{key}"
            for fmt in ("json", "yaml", "text"):
                command = f"app:config --source {layer} --path {shlex.quote(path)} --format={fmt}"
                yield Case(
                    f"{contract}/{fmt}",
                    [(command, 0)],
                    {".lando.yml": document},
                    nested=True,
                    contract=contract,
                )
    for field, (body, valid, invalid) in STRICT.items():
        for code, value in enumerate((valid, invalid)):
            name = "invalid" if code else "valid"
            yield Case(
                f"strict/{field}/{name}",
                [("app:config:validate --format=json", code)],
                {".lando.yml": ("name: demo\n" + body.format(value) + "\n").encode()},
            )
    yield Case("catalog/recipes", [("recipes --format=text", 0)])
    for family in ("recipes", "templates"):
        for item in data[family]:
            yield Case(f"catalog/{family}/{item}", [(f"{family}:describe {item} --format=text", 0)])
    tab = "__internal:complete 1 bash 1 lando fx:"
    hit = b"lando-completion 1 none\nfx:dump\tRun fx:dump.\n"
    for scope in ("system", "user", "app"):
        name = f"installed/{scope}"
        for variant, command in [
            ("list", "help --all"),
            ("direct", "fx:dump --help"),
            ("alias", "help fx:dump"),
            ("json", "fx:dump --help --format=json"),
            ("complete", tab),
        ]:
            group = variant if variant in ("list", "complete") else "help"
            yield Case(
                f"{name}/{variant}",
                [(command, 0)],
                {".lando.yml": b"name: demo\n"},
                plugin=scope,
                contract=f"{name}/{group}",
                replies={0: hit} if variant == "complete" else {},
            )

    yield Case(
        "installed/app/unregister",
        [("help --all", 0), (tab, 0), (tab, 0), ("help --all", 0)],
        {".lando.yml": b"name: demo\n"},
        plugin="app",
        edits={2: (".lando/plugins/registry.json", b"{}")},
        replies={1: hit, 2: b"lando-completion 1 none\n"},
    )


def install_plugin(env, app, scope):
    # core/test/cli/fixtures/plugin-inputs-fixture.ts, with no runnable operation.
    roots = {
        "system": Path(env["LANDO_SYSTEM_PLUGIN_ROOT"]),
        "user": Path(env["LANDO_USER_DATA_ROOT"]),
        "app": app / ".lando",
    }
    package = roots[scope] / "plugins/@example-fx"
    package.mkdir(parents=True)
    ident = {"name": "@example/fx", "version": "1.0.0"}
    registry = {ident["name"]: {**ident, "path": str(package)}}
    (package.parent / "registry.json").write_text(json.dumps(registry))
    command = {"id": "fx:dump", "summary": "Run fx:dump."}
    manifest = {**ident, "api": 4, "entry": "index.ts", "contributes": {"commands": [command]}}
    (package / "package.json").write_text(json.dumps({**ident, "landoPlugin": manifest}))
    (package / "index.ts").write_text("""import {Schema} from "effect";
export const commands = new Map([["fx:dump", async () => ({
  id: "fx:dump", namespace: "fx", bootstrap: "minimal", resultSchema: Schema.String,
  summary: "Run fx:dump.", run: () => { throw Error("unexpected command execution") }
})]]);
""")
    return package.parent


def selector_ok(name, out):
    _, source, key, fmt = name.split("/")
    path, value = SELECTORS[key]
    if fmt == "text":
        expected = json.dumps(value, separators=(",", ":")) if value is not None else ""
        if source == "merged":
            if isinstance(value, str):
                expected = value
            return out == ((expected + "\n").encode() if expected else b"")
        return out.startswith(b"canonical\t/") and out.endswith(f".lando.yml\t{expected}\n".encode())
    if fmt == "yaml":
        values = value if isinstance(value, list) else [value] if value else []
        field = b"      document:" if source == "raw" else b"  value:"
        return (
            out.startswith(b"apiVersion: v4\ncommand: app:config\nok: true\n")
            and f"  source: {source}\n".encode() in out
            and path.encode() in out
            and (field in out) == (value is not None)
            and all(item.encode() in out for item in values)
        )
    envelope = json.loads(out)
    if envelope["command"] != "app:config" or envelope["apiVersion"] != "v4" or envelope["ok"] is not True:
        return False
    expected = {"source": source, "path": path}
    if source == "raw":
        file = envelope["result"]["layers"][0]["file"]
        if not file.endswith("/synthetic app/.lando.yml"):
            return False
        layer = {"layer": "canonical", "form": "yaml", "file": file}
        if value is not None:
            layer["document"] = value
        expected["layers"] = [layer]
    elif value is not None:
        expected["value"] = value
    return envelope["result"] == expected
