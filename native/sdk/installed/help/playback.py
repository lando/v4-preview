"""Play back fixed synthetic disk observations through the typed help seam."""
import argparse
import json
from pathlib import Path
import tempfile

from check import build, compare, invoke, literal
from comparison import SCOPES, _fixture, _snapshot, _wire

# Reviewed independently of the files under test. No schema inference.
SPEC = dict(api=1, id="fx:dump", owner="@example/fx", version="1.0.0", summary="Run fx:dump.",
            manifest="657b513325a11f73347c03dc95e9c9452511c32fe72fc196f4378633816a3147",
            policy="unspecified", streaming=False, flags=[], args=[], defaults=[])


def capture(roots, selected):
    # Stationary test directories only. Never follow a registration to a path.
    sources = []
    for scope in (selected, *(s for s in SCOPES if s != selected)):
        root = roots[scope] / "plugins"
        packages = []
        if scope == selected:
            path = root / "@example-fx"
            packages.append(dict(path=str(path), body=(path / "package.json").read_bytes().decode()))
        sources.append(dict(scope=scope, root=str(root), registry=(root / "registry.json").read_bytes().decode(),
                            packages=packages))
    return sources


def samples(cases):
    lines = ["namespace probe", "priv fn sample(name: str) -> Option<str> {"]
    for key, sources in cases.items():
        lines.append(f"    if name == {literal(key)} {{ return .Some({literal(json.dumps(sources))}) }}")
    return "\n".join([*lines, "    .None", "}"])


def run(root, renderer):
    pins, cases, locations = {}, {}, {}
    for scope in SCOPES:
        base = root / scope
        base.mkdir()
        env, app, roots = _fixture(str(base))
        locations[scope] = (app, env, roots)
        expected = _snapshot(scope, roots, SPEC["summary"])
        pins[scope] = expected, dict(SPEC, provenance=scope)
        cases[scope] = capture(roots, scope)

    # Alter one thing at a time after the independent pins have been fixed.
    app, env, roots = locations["app"]
    rejected = {"missing": cases["app"][:-1], "order": cases["app"][::-1]}
    for name, path, replacement in (
        ("unregistered", "app/registry.json", b"{}"),
        ("registry", "app/registry.json", None),
        ("inactive", "system/registry.json", None),
        ("bytes", "app/@example-fx/package.json", None),
    ):
        scope, relative = path.split("/", 1)
        file = roots[scope] / "plugins" / relative
        original = file.read_bytes()
        file.write_bytes(original + b" " if replacement is None else replacement)
        rejected[name] = capture(roots, "app")
        file.write_bytes(original)
    # Matching observation pin with a deliberately inconsistent descriptor.
    conflicts = dict(owner="@example/other", version="1.0.1", provenance="user",
                     manifest="0" * 64, summary="Wrong.")
    for i, (field, value) in enumerate(conflicts.items(), 2):
        sample = json.loads(pins["app"][0])
        sample["sources"][1]["registry"] += " " * i
        pins[field] = _wire(sample), {**pins["app"][1], field: value}
        rejected[field] = sample["sources"]

    binary = build(root, pins.values(), playback=samples({**cases, **rejected}))
    refusals = [(name, "fx:dump", "--help") for name in rejected]
    refusals.extend([(), ("unknown", "fx:dump", "--help"), ("app", "fx:dump"),
                     ("app", "help", "other:dump"), ("app", "fx:dump", "--help", "--yes")])
    for args in refusals:
        if invoke(binary, args, b"", app, env) != (2, b"", b""):
            raise AssertionError(args)
    for scope, (app, env, roots) in locations.items():
        for args in (("fx:dump", "--help"), ("help", "fx:dump"), ("fx:dump", "--help", "--format=json")):
            machine = "--format=json" in args
            row = dict(id="fx:dump", plugin="@example/fx", summary="Run fx:dump.", scope=scope,
                       flags={}, args={}, format="json" if machine else "text")
            expected = invoke(renderer, (), json.dumps(row).encode(), app, env)
            compare(invoke(binary, (scope, *args), b"", app, env), expected, (scope, args), machine)
        if capture(roots, scope) != cases[scope] or Path(env["LANDO_USER_CACHE_ROOT"]).exists():
            raise AssertionError(("fixture changed", scope))
    print("6 exact renderer text, 3 JSON projections and", len(refusals), "refusals passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("renderer", type=lambda path: Path(path).resolve(strict=True))
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp), parser.parse_args().renderer)
