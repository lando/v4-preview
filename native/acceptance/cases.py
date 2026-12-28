"""Offline cases. Never execute guide scripts, application tooling or providers."""

from dataclasses import dataclass, field


@dataclass
class Case:
    name: str
    steps: list[tuple[str, int]]
    files: dict[str, bytes] = field(default_factory=dict)
    nested: bool = False
    benchmark: bool = False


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
    for token in sorted({t for c in inventory["commands"] for t in c["tokens"]} | {"help"}):
        yield Case("help/" + token, [(token + " --help", 0)])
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
