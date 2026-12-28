"""Offline cases. Never execute guide scripts, application tooling or providers."""

from dataclasses import dataclass, field


@dataclass
class Case:
    name: str
    steps: list[tuple[str, int]]
    files: dict[str, bytes] = field(default_factory=dict)
    nested: bool = False
    benchmark: bool = False
    contract: str = ""
    edits: dict[int, tuple[str, bytes]] = field(default_factory=dict)
    replies: dict[int, bytes] = field(default_factory=dict)
    index_tasks: dict[int, str] = field(default_factory=dict)
    corrupt_before: int | None = None
    plugin: str = ""


APP = {
    ".lando.yml": b"""name: demo
services:
  web:
    type: node:22
  db:
    type: postgres
tooling:
  lint:
    service: web
    cmd: echo lint
"""
}
GUIDES = {
    "adminer/adminer-demo",
    "app-lifecycle/app-lifecycle-create-config-invalid",
    "your-landofile/selector-quoted-key",
    "your-landofile/typed-spelling",
    "your-landofile/your-landofile-demo",
    "zero-services/zero-services-demo",
}


def cases(inventory, source):
    yield Case("cli/version", [("--version", 0)], benchmark=True)
    yield Case("cli/help", [("--help", 0)], benchmark=True)
    yield Case("cli/all", [("help --all", 0)])
    yield Case("cli/unknown", [("no-such-command --format=json", 2)], benchmark=True)
    owners = {token: c["id"] for c in inventory["commands"] for token in c["tokens"]}
    owners["help"] = "cli:help"
    for token, owner in sorted(owners.items()):
        yield Case("help/" + token, [(token + " --help", 0)], contract="help/" + owner)
    yield Case("recipes/list", [("recipes --format=json", 0)], benchmark=True)
    for recipe in inventory["recipes"]:
        yield Case("recipe/" + recipe, [(f"recipes:describe {recipe} --format=json", 0)])
    for shell in ["bash", "fish", "zsh", "powershell"]:
        yield Case(
            "completion/" + shell,
            [(f"__internal:complete 1 {shell} 1 lando star", 0)],
            benchmark=shell == "bash",
        )
    yield Case("completion/protocol", [("__internal:complete 2", 1)])
    yield Case("completion/shell", [("__internal:complete 1 pwsh", 1)])
    yield Case("completion/index", [("__internal:complete 1 bash 01 lando", 1)])
    yield Case("completion/options", [("__internal:complete 1 bash 1 lando --format=", 0)])
    probe = [("__internal:complete 1 bash 2 lando unknownXYZ", 0)]
    yield Case("discovery/absent", probe, benchmark=True)
    yield Case("discovery/parent", probe, APP, nested=True, benchmark=True)
    yield Case("discovery/stop", probe, {**APP, "nested/.lando.stop": b""}, nested=True)
    for layer in ("", ".base", ".dist", ".upstream", ".local", ".user"):
        for ext in ("yml", "ts"):
            marker = f".lando{layer}.{ext}"
            body = b"name: nested\n" if ext == "yml" else b'throw Error("never load")'
            yield Case("discovery/" + marker, probe, {marker: body}, nested=True)
    for root, paths in inventory["fixtures"].items():
        files = {
            p: (source / root / p).read_bytes()
            for p in paths
            if "/" not in p and p.startswith(".lando") and p.endswith((".yml", ".ts", ".stop"))
        }
        name = root.removeprefix("docs/guides/").replace("fixtures/", "")
        yield Case("marker/" + name, probe, files, nested=True)
        if name in GUIDES:
            expected = 1 if name.endswith("typed-spelling") else 0
            yield Case("lint/" + name, [("app:config:lint --format=json", expected)], files)
    layers = {**APP, ".lando.local.yml": b"name: demo-local\n"}
    for fmt in ("json", "yaml", "text"):
        yield Case(
            f"config/{fmt}", [(f"app:config --format={fmt}", 0)], layers, nested=True, benchmark=fmt == "json"
        )
    yield Case(
        "config/malformed", [("app:config --format=json", 1)], {".lando.yml": b"name: [\n"}, benchmark=True
    )
    yield Case("config/missing", [("app:config --format=json", 1)])
    yield Case(
        "flow/cache",
        [
            ("app:cache:refresh --format=json", 0),
            ("__internal:complete 1 bash 1 lando lin", 0),
        ],
        APP,
    )
    yield Case(
        "flow/edit",
        [
            ("init . --recipe=empty --name=shop --yes --format=json", 0),
            ("app:config --format=json", 0),
            ("app:config set name shop-feature --local --format=json", 0),
            ("app:config set name shop-feature --local --format=json", 0),
            ("app:config get name --jq .result.value", 0),
            ("app:config unset name --local --dry-run --format=json", 0),
            ("app:config set name shop-typo --locla --format=json", 2),
            ("app:config:unset name --local --format=json", 0),
            ("app:config get name --jq .result.value", 0),
        ],
    )


def slice_cases(inventory):
    """Additional public argv for the integrated CLI. No standalone adapters."""
    for shell in ("bash", "fish", "zsh", "powershell", "pwsh"):
        yield Case(f"script/{shell}", [(f"completion {shell}", 0)])
    for name, words in {
        "all": "1 lando ''",
        "multiword": "3 lando db export --serv",
        "value": "3 lando start --renderer pl",
        "global": "3 lando --format json star",
        "help": "2 lando help scr",
        "separator": "3 lando start -- --f",
        "selector": "3 lando app:config get services.web.",
        "empty-service": "3 lando exec --service ''",
    }.items():
        yield Case("cursor/" + name, [("__internal:complete 1 bash " + words, 0)])

    refresh = ("app:cache:refresh --format=json", 0)
    task = ("__internal:complete 1 bash 1 lando lin", 0)
    services = ("__internal:complete 1 bash 2 lando exec ''", 0)
    empty = b"lando-completion 1 none\n"
    fresh = empty + b"lint\n"
    service_list = b"lando-completion 1 files\ndb\nweb\n"
    yield Case(
        "cache/fresh",
        [task, refresh, task, services, ("__internal:complete 1 bash 2 lando ssh --service=w", 0)],
        APP,
        nested=True,
        index_tasks={1: "lint"},
        replies={0: empty, 2: fresh, 3: service_list, 4: empty + b"--service=web\n"},
    )
    yield Case(
        "cache/corrupt",
        [refresh, task, services, task, services],
        APP,
        index_tasks={0: "lint"},
        corrupt_before=3,
        replies={1: fresh, 2: service_list, 3: empty, 4: b"lando-completion 1 files\n"},
    )
    for reason, edit in {
        "source": (".lando.yml", APP[".lando.yml"].replace(b"lint:", b"lintnew:")),
        "layer": (".lando.local.yml", b"name: demo-local\n"),
        "lock": (".lando.lock.yml", b"{}\n"),
        "dependency": ("package.json", b"{}\n"),
    }.items():
        yield Case(
            "cache/stale-" + reason,
            [refresh, task, services, task, services],
            APP,
            nested=True,
            edits={3: edit},
            index_tasks={0: "lint"},
            replies={1: fresh, 2: service_list, 3: empty, 4: b"lando-completion 1 files\n"},
        )
    yield Case(
        "cache/recompile",
        [refresh, task, task, refresh, task],
        APP,
        edits={2: (".lando.yml", APP[".lando.yml"].replace(b"lint:", b"lintnew:"))},
        index_tasks={0: "lint", 3: "lintnew"},
        replies={1: fresh, 2: empty, 4: empty + b"lintnew\n"},
    )

    for name, command, code in [
        ("yaml", "version --format=yaml", 0),
        ("json", "version --format=json", 0),
        ("fields", "version --json=platform,core", 0),
        ("duplicate", "version --json=core,core", 1),
        ("table", "version --format=table", 2),
        ("ndjson", "version --format=ndjson", 2),
        ("color", "help --color=always", 0),
        ("help-json", "help version --format=json", 0),
        ("topic", "help app", 0),
        ("unknown-flag", "version --format=json --bad", 2),
        ("renderer", "version --renderer=bad", 2),
        ("log-level", "version --format=json --log-level=bad", 2),
        ("missing-format", "version --format", 2),
        ("suggestion", "startt --format=json", 2),
    ]:
        yield Case("ui/" + name, [(command, code)])

    layers = {**APP, ".lando.local.yml": b"name: demo-local\n"}
    for name, flags in [
        ("raw", "--source raw --format=json"),
        ("merged", "--source merged --format=json"),
        ("path", "--source merged --path name --format=json"),
        ("yaml", "--source merged --format=yaml"),
        ("text", "--source merged --format=text"),
    ]:
        yield Case("authored/" + name, [("app:config " + flags, 0)], layers, nested=True)
    for name, files, code in [
        ("valid", layers, 0),
        ("syntax", {".lando.yml": b"name: [\n"}, 1),
        ("duplicate", {".lando.yml": b"name: demo\nname: two\n"}, 1),
        ("schema", {".lando.yml": b"name: demo\nservices:\n  web:\n    type: 17\n"}, 1),
    ]:
        yield Case("validate/" + name, [("app:config:validate --format=json", code)], files)
    yield Case(
        "validate/subcommand", [("app:config validate --format=json", 0)], APP, contract="validate/valid"
    )
    for template in inventory["templates"]:
        yield Case("template/" + template, [(f"templates:describe {template} --format=json", 0)])
