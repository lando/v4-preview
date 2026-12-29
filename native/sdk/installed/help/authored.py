"""Compare independently pinned, package-authored inert pages with the local renderer."""
import argparse
import json
from pathlib import Path
import tempfile

from check import compare, digest, invoke, literal
from build import build
from comparison import SCOPES, _fixture, _observation, _wire

MANIFEST = "180c799ec05b476423770e439a91b4171e3cc7ddc300e28fcc07e75bbb49a2e8"
CONTENT = {
    "simple": "135af1b12daf2630402881f459ea3a21b8ebb16607da5c737117dd6048b748de",
    "rich": "1ad713e82a6a306c3db600a0d0831984808a9951c08f5e8ec7ef92af5bce36b2",
}
ALIASES = ["dump", "fx:export"]


def field(name, kind, description, options=(), required=False):
    return dict(name=name, kind=kind, description=description, options=list(options),
                required=required, multiple=False, stdio="")


def documents():
    simple = dict(api=1, id="fx:dump", owner="@example/fx", version="1.0.0", manifest=MANIFEST,
                  summary="Run fx:dump.", aliases=ALIASES, flags=[], args=[], defaults=[])
    rich = dict(simple, flags=[field("mode", "string", "Mode.", ("short", "long")),
                               field("count", "integer", "Count."), field("check", "boolean", "Check first.")],
                args=[field("file", "string", "Output.", required=True)],
                defaults=[dict(name="mode", value="short"), dict(name="check", value=False),
                          dict(name="count", value=2)])
    return simple, rich


def rejected(page):
    mode, count, check = page["flags"]
    arg = page["args"][0]
    for key, value in dict(api=2, owner="@example/other", version="1.0.1", manifest="0"*64,
                           id="fx:other", summary="Changed.", implementation="validated", entry="index.ts",
                           provenance="app", policy="when-needed", capabilities=["Fs"]).items():
        yield _wire({**page, key: value})
    for aliases in ([], ALIASES[::-1], ["dump", "dump"], ["fx:dump"], ["help"]):
        yield _wire(dict(page, aliases=aliases))
    for change in (dict(kind="path"), dict(stdio="stdout"), dict(options=["short", "short"]),
                   dict(multiple=True), dict(required=True), dict(sensitive=True), dict(extra=True), dict(name="format"),
                   dict(name="count"), dict(name="auth-token"), dict(options=["short", "sk-abc"]),
                   dict(description="Other."), dict(description="/home/private"), dict(description="x"*161)):
        yield _wire(dict(page, flags=[{**mode, **change}, count, check]))
    for args in ([dict(arg, name="auth-token")], [dict(arg, name="unreviewed")], [arg, arg], [dict(arg, name="mode")], [dict(arg, kind="integer")],
                 [dict(arg, name="short", required=False), arg], [arg]*9):
        yield _wire(dict(page, args=args))
    for name, value in (("mode", "other"), ("count", -1), ("count", 2147483648),
                        ("count", 0.5), ("count", True), ("check", 1), ("check", "false"),
                        ("file", "out"), ("mode", None), ("mode", {}), ("mode", [])):
        yield _wire(dict(page, defaults=[dict(name=name, value=value)]))
    yield _wire(dict(page, defaults=[page["defaults"][0]]*2))
    yield _wire(dict(page, flags=[check]*33))
    wire = _wire(page)
    for key in (b"api", b"name", b"value"):
        for duplicate in (key, b'\\u%04x' % key[0] + key[1:]):
            yield wire.replace(b'"'+key+b'":', b'"'+duplicate+b'":0,"'+key+b'":', 1)
    # Closing brackets in string data must never lower the pre-decode depth.
    yield b'["]",' * 800 + b'0' + b',"["]' * 800
    yield from (wire + b" ", wire + b"{}", wire[:-1], b"[["*4096, b" "*16385, b"\xff")


def fixture(sources, bad):
    code = ["namespace probe",
            f"priv fn fixture_sources() -> str {{ {literal(json.dumps(sources))} }}",
            f'priv fn fixture_manifest() -> str {{ "{MANIFEST}" }}',
            "priv fn reviewed_digest(key: str) -> Option<str> {"]
    # Give malformed inputs matching hashes to exercise the decoder itself.
    pins = {**CONTENT, **{key: digest(wire) for key, wire in bad.items()}}
    for key, value in pins.items():
        code.append(f'    if key == "{key}" {{ return .Some("{value}") }}')
    return "\n".join([*code, "    .None", "}"])


def run(tmp, renderer):
    env, app, roots = _fixture(tmp)
    sources = [_observation(scope, roots[scope], "Run fx:dump." if scope == "app" else None,
                            claims={"aliases": ALIASES}) for scope in SCOPES]
    package = next(s for s in sources if s["scope"] == "app")["packages"][0]
    if digest(package["body"].encode()) != MANIFEST:
        raise AssertionError("Review changed synthetic manifest")
    simple, rich = documents()
    bad = {str(i): wire for i, wire in enumerate(rejected(rich))}
    cases = dict(simple=_wire(simple), rich=_wire(rich))
    binary = build(Path(tmp), authored=fixture(sources, bad))
    for key, wire in [*bad.items(), ("simple", cases["rich"])]:
        if invoke(binary, (key, "json"), wire, app, env) != (2, b"", b""):
            raise AssertionError(("expected silent refusal", key))
    for key in ("simple", "rich"):
        wire = cases[key]
        if invoke(binary, (key, "aliases"), wire, app, env) != (0, _wire(ALIASES)+b"\n", b""):
            raise AssertionError(("aliases", key))
        row = dict(id="fx:dump", summary="Run fx:dump.", plugin="@example/fx", scope="app", flags={}, args={})
        if key == "rich":
            row.update(flags=dict(mode=dict(type="option", description="Mode.", options=["short", "long"],
                                            default="short"),
                                  count=dict(type="option", valueType="integer", description="Count.", default=2),
                                  check=dict(type="boolean", description="Check first.", default=False)),
                       args=dict(file=dict(type="option", description="Output.", required=True)))
        for fmt in ("text", "json"):
            oracle = invoke(renderer, (), _wire(dict(row, format=fmt)), app, env)
            compare(invoke(binary, (key, fmt), wire, app, env), oracle, (key, fmt), fmt == "json")
    if Path(env["LANDO_USER_CACHE_ROOT"]).exists():
        raise AssertionError("Unexpected Lando cache")
    print("2 exact text, 2 projected JSON, 2 alias lists and", len(bad)+1, "refusals passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("renderer", type=lambda p: Path(p).resolve(strict=True))
    with tempfile.TemporaryDirectory() as tmp:
        run(tmp, parser.parse_args().renderer)
