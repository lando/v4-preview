#!/usr/bin/env python3
"""Every service type with no version, a valid version and an unknown one, alone and in pairs.

  service_types.py generate BIN   rewrite service-types.json.xz from BIN (the TypeScript CLI)
  service_types.py check BIN      compare native BIN with the stored answers

Each app runs four commands as text and as JSON, with no engine. DIFFERS names what native answers
in its own way, and why. An entry that no longer differs fails the check.
"""
import hashlib
import json
import lzma
import re
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cli

STORE = cli.HERE / "service-types.json.xz"
COMMANDS = {"start": ["start", "--dry-run"], "info": ["info"], "lint": ["app:config:lint"], "refresh": ["app:cache:refresh"]}
TIME = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z|(?<="epochMilliseconds":)\d+')
# `info` asks about all containers at once, and the first to fail is the one it names.
FIRST = re.compile(r"/containers/lando-demo--[a-z-]+/json")
# One pinned version for each family that has any.
FAMILIES = {
    "adminer": "6", "apache": None, "compose": None, "desktop": None, "dotnet": "9.0", "elasticsearch": "8", "go": "1.27",
    "lando": None, "localstack": None, "mailhog": None, "mailpit": None, "mariadb": "11.4", "meilisearch": "1", "memcached": "1.6",
    "minio": None, "mongodb": "8.0", "mssql": "2022", "mysql": "8.4", "nginx": None, "node": "22", "opensearch": "2",
    "php": "8.4", "phpmyadmin": "5", "postgres": "17", "python": "3.13", "rabbitmq": "4", "redis": "7", "ruby": "3.4",
    "solr": "9", "static": "nginx", "tomcat": "11", "valkey": "8", "varnish": "7", "xhgui": None,
}
EXTRA = {
    "unknown": ["nope"], "unknown-version": ["alpine:3.20"], "two-unknown": ["nope", "alpine:3.20"], "known-and-unknown": ["nginx:1.27", "alpine:3.20"],
    "two-versions": ["nginx:1.27", "php:5.2"], "unknown-first": ["nope", "nginx"], "unknown-last": ["nginx", "nope"],
    "empty-version": ["nginx:"], "empty-name": [":8"], "two-colons": ["mariadb:10:6"], "case": ["Nginx"], "three": ["nope", "node:3", "mysql:1"],
}

# One value for every message that the expression parser has.
EXPRESSIONS = [
    "{{ a b }}", "{{ a 'b' }}", "{{ a ? b }}", "{{ a ? b : }}", "{{ (a }}", "{{ [a b] }}", "{{ {a} }}", "{{ {1: a} }}", "{{ a.1 }}", "{{ a | 1 }}",
    "{{ a | b.1 }}", "{{ a | b.c }}", "{{ a | url }}", "{{ url }}", "{{ url.x.y }}", "{{ url(a) }}", "{{ url[a] }}", "{{ a.b(c) }}", "{{ a[1.5] }}",
    "{{ a ?? b }}", "{{ @ }}", "{{ \u00e9 }}", "{{ 'a\\q' }}", "{{ 'a }}", "{{ a", "{{# a", "{{ if a }}", "{{ end }}", "${{ a", "{{ }}", "{{ a; }}",
    "{{ " + "9" * 400 + " }}", "{{ a == }}", "{{ ! }}", "{{ a( }}", "{{ a(b c) }}", "{{ a.url }}", "${A:b}", "${A.}", "${A.é}", "${AB C}", "${A\u00a0}",
]

# Apps where one service depends on another, or where more than the services is written.
WHOLE = {
    "two-parameters": """  web: {type: nginx, environment: {U: "${services.web.url}"}}
  job: {type: node:22, environment: {U: "${A.}", V: "${A,,}"}}
  last: {type: nginx:1.27}
""",
    "beside-tooling": """  web:
    type: nginx:1.27
tooling:
  hi:
    service: web
    cmd: echo hi
""",
    "frameworks": """  web: {type: php:8.3, framework: nope}
  job: {type: nginx:1.27}
  last: {type: go:1.27, framework: nope}
""",
    "dependent": """  web: {type: node:22, environment: {U: "{{ services.db.creds.user }}"}}
  db: {type: postgres:1}
""",
    "dependent-bad": """  web: {type: nginx:1.27, environment: {U: "{{ services.db.creds.user }}"}}
  db: {type: postgres}
  job: {type: nope}
""",
    "worker": """  web: {type: nginx:1.27}
  job: {from: web, command: [a]}
""",
    "retired-version": "  web: {type: dotnet:5.0}\n",
    "adminer-two": """  web: {type: adminer}
  db: {type: postgres}
  job: {type: postgres:17}
""",
    "no-type": "  web: {environment: {A: b}}\n",
}

# (app, command), or the app with every command, and the reason.
DIFFERS = {
    "parameter-emoji": "The reference quotes half of the character. Native text holds only whole ones.",
    "mailhog-bare": "Native reports no deprecated service types yet.",
} | {(app, "start"): "Without an engine, native shows the preview before `lando setup` has made a certificate authority."
     for app in ("apache-bare", "dotnet-bare", "dotnet-pinned", "php-pinned", "tomcat-bare", "tomcat-pinned")}


def differs(name):
    app, command, _ = name.split("/")
    return app in DIFFERS or (app, command) in DIFFERS


def apps():
    found = {name: services(*types) for name, types in EXTRA.items()}
    for family, version in FAMILIES.items():
        found[f"{family}-bare"] = services(family)
        found[f"{family}-bad"] = services(f"{family}:0.0.1")
        found[f"{family}-bad-pair"] = services(f"{family}:0.0.1", "alpine:3.20")
        if version:
            found[f"{family}-pinned"] = services(f"{family}:{version}")
    for name, value in {
        "member": "${services.web.url}", "open": "${HOME", "digit": "${1A}", "empty": "${}", "slash": "${HOME/a/b}", "equals": "${A:=b}",
        "plus": "${A+b}", "mark": "${A?b}", "two": "${A##b}", "comma": "${A,,}", "space": "${A b}", "bang": "${!A}", "wide": "${A\u00e9}",
        "plain": "${A}", "default": "${A:-b}", "unset": "${A-b}", "error": "${A:?b}", "other": "${A:+b}", "secret": "${secret:}",
    }.items():
        found[f"parameter-{name}"] = services("nginx", environment={"U": value})
    found["parameter-and-type"] = services("nginx:1.27", environment={"U": "${services.web.url}"})
    found["parameters"] = services("nginx", environment={f"V{at}": value for at, value in enumerate(EXPRESSIONS)})
    found["parameter-emoji"] = services("nginx", environment={"U": "{{ \U0001f600 }}"})
    found["settings"] = services("nginx:1.27", "node:22", environment={"MODE": "dev"})
    found["webroot"] = services("nginx:1.27", webroot="public")
    return found | WHOLE


def services(*types, **settings):
    return {name: {"type": kind, **settings} for name, kind in zip(("web", "job", "last"), types)}


def landofile(services):
    if isinstance(services, str):
        return f"name: demo\nservices:\n{services}"
    lines = ["name: demo", "services:"]
    for name, service in services.items():
        lines.append(f"  {name}:")
        for key, value in service.items():
            if isinstance(value, dict):
                lines.append(f"    {key}:")
                lines += [f"      {inner}: {json.dumps(text, ensure_ascii=False)}" for inner, text in value.items()]
            else:
                lines.append(f"    {key}: {json.dumps(value)}")
    return "\n".join(lines) + "\n"


def stable(text, key):
    return FIRST.sub("/containers/<first>/json", TIME.sub("<time>", text)).replace(f"demo-{key}", "demo-<folder>")


def answer(binary, name, app):
    rows = {}
    for command, argv in COMMANDS.items():
        for form in ("text", "json"):
            with tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch).resolve()
                folder = root / "app"
                folder.mkdir()
                (folder / ".lando.yml").write_text(landofile(app), encoding="utf-8")
                # What `lando setup` leaves behind.
                (root / "data/plugin-state/@lando/provider-lando").mkdir(parents=True)
                key = hashlib.sha256(str(folder).encode()).hexdigest()[:12]
                row = cli.invoke(binary, [*argv, f"--format={form}"], cli.environment(root), folder)
                rows[f"{name}/{command}/{form}"] = {field: stable(text, key) if field != "code" else text for field, text in row.items()}
    return rows


def collect(binary, workers):
    with ThreadPoolExecutor(workers) as pool:
        found = {}
        for rows in pool.map(lambda item: answer(Path(binary).resolve(), *item), apps().items()):
            found |= rows
        return found


def generate(binary):
    found = collect(binary, 3)
    STORE.write_bytes(lzma.compress(json.dumps(found, ensure_ascii=False, separators=(",", ":")).encode(), preset=9))
    print(f"{len(found)} answers")


def check(binary):
    expected = json.loads(lzma.decompress(STORE.read_bytes()))
    found = collect(binary, 8)
    if expected.keys() != found.keys():
        sys.exit(f"The stored answers differ in {sorted(expected.keys() ^ found.keys())}")
    differ = {name for name in expected if expected[name] != found[name]}
    settled = [name for name in expected if differs(name) and name not in differ]
    if settled:
        sys.exit(f"These no longer differ, so take them out of DIFFERS: {settled}")
    wrong = [name for name in expected if name in differ and not differs(name)]
    for name in wrong:
        print(f"DIFF {name}")
        for key in ("code", "out", "err"):
            if expected[name][key] != found[name][key]:
                print(f"  {key}\n    want {str(expected[name][key])[:700]!r}\n    have {str(found[name][key])[:700]!r}")
    print(f"service types: {len(expected) - len(differ)}/{len(expected)} equal, {len(differ) - len(wrong)} known to differ")
    return 1 if wrong else 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("generate", "check"):
        sys.exit({"generate": generate, "check": check}[sys.argv[1]](sys.argv[2]))
    sys.exit(__doc__)
