"""Wire command packages at build time. Never load user files or run package scripts."""
import json
import os
import re
from pathlib import Path

os.chdir(Path(__file__).resolve().parent)
version = os.environ.get("LANDO_CORE_VERSION", "4.0.0-dev+native")
bun = Path("../.bun-version").read_text().strip()
if not all(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?", v) for v in (version, bun)):
    raise SystemExit("Invalid version stamp")
Path("cli/stamp.blood").write_text(f'''namespace lando
fn version() -> str {{ "{version}" }}
fn catalog_bun() -> str {{ "{bun}" }}
''')

catalog = json.loads(Path("catalog.json").read_text())
aliases = {alias for row in catalog["commands"] for alias in row[1:]}
commands = "\n".join(" ".join(row) for row in catalog["commands"])


def literal(text):
    if '"#' in text:
        raise SystemExit("Unsafe catalog string delimiter")
    return 'r#"' + text + '"#'


with open("cli/catalog.blood", "w") as out:
    print("namespace lando\n", file=out)
    print("fn aliases() -> str { " + literal(commands) + " }\n", file=out)
    print("fn page_data(topic: str) -> str {", file=out)
    for topic, page in catalog["pages"].items():
        data = json.dumps(page, ensure_ascii=False, separators=(",", ":"))
        print(f'    if topic == {literal(topic)} {{ return {literal(data)} }}', file=out)
    print('    ""\n}', file=out)


# Workspace membership and dependency grants live in the tracked Blood manifests.
# Only reviewed command owners may contribute routes. Libraries cannot opt in.
def write_routes(owners):
    routes = {}
    for name in owners:
        if not re.fullmatch("[a-z][a-z0-9_]*", name):
            raise SystemExit(f"Invalid package name {name}")
        manifest = Path(name) / "commands.txt"
        for token in manifest.read_text().splitlines():
            if (not re.fullmatch("[a-z_][a-z0-9:_-]*", token)
                    or token in routes or token in aliases or token in ("meta:version", "help")):
                raise SystemExit(f"Invalid or duplicate command {token!r} in {manifest}")
            routes[token] = name

    needs = " needs { std.sys.Stdio }" if routes else ""
    with open("cli/routes.blood", "w") as out:
        print("namespace lando\n", file=out)
        print("fn route(id: str, args: Vec<str>) -> Option<u8>" + needs + " {", file=out)
        for token, package in routes.items():
            print(f'    if id == "{token}" {{ return .Some({package}.run(args)) }}', file=out)
        print('    .None\n}', file=out)


if __name__ == "__main__":
    write_routes(())
