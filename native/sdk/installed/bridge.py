"""Compile the SDK with the discovery owner's pinned pure selection and cursor code."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

from build import HERE
from documents import check_documents
from check import verify_reference
from comparison import _fixture, _observation, _wire, _read, _compare, SCOPES

PINS = {
    "commands": "0dbab4d4fb66ae0edaf5e374728d70e71b1256016cdceb1c84d473740bbffad0",
    "cursor": "dbc0475d68f83f8670e3fc03cd1192285ec61490b04c55c3dd4ca1286d6a21bf",
    "catalog": "ccb6af3fdd563471a114eab054ded70752f4a7bb72127ea7e580b8fdd9861893",
    "index": "26cb8e9c30551ae11ab08d4601e4a2836f2b5187447db57d96b936fd5fa6f664",
    "main": "417a73a661d0a419123e6d6acb757da0bd5045e0b9ad45e6e3a52970405900c7",
}


def stage(root, source):
    sdk, host = root / "sdk", root / "discovery"
    host.mkdir()
    sdk.mkdir()
    for path in HERE.parent.glob("*.blood"):
        shutil.copy(path, sdk)
    for name, digest in PINS.items():
        raw = (source / f"{name}.blood").read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError(f"Unreviewed discovery input {name}")
        lines = raw.decode().splitlines(keepends=True)
        # Only data types, safe_text, token, at and encode. No paths, cache or filesystem.
        if name == "index":
            lines = lines[:40] + lines[153:157] + lines[182:193]
        if name == "main":
            lines = lines[:6] + lines[14:28]
        (host / f"{name}.blood").write_text("".join(lines))
    data = json.loads((HERE.parents[1] / "catalog.json").read_text())
    occupied = {token for command in data["commands"] for token in command} | {"help"}
    (host / "context.blood").write_text(
        'namespace discovery\n'
        f'priv fn host_root() -> str {{ {json.dumps(str(root))} }}\n'
        f'priv fn occupied() -> Vec<str> {{ {json.dumps(sorted(occupied))} }}\n')
    shutil.copy(HERE / "bridge.blood.in", host / "bridge.blood")
    (host / "package.blood").write_text(
        'Package { name: "discovery", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }] }')
    (root / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["sdk", "discovery"] }')
    binary = root / "complete"
    for args in (["lint"], ["build", "discovery.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], check=True, cwd=root)
    return binary


def compare(root, binary, reference):
    env, app, roots = _fixture(str(root))
    observed = {s: _observation(s, roots[s], None) for s in SCOPES}
    count = 0

    def run(*words, contains=None, absent=None):
        nonlocal count
        args = ("__internal:complete", "1", "bash", str(len(words)), "lando", *words)
        out = _read(reference, app, env, args)
        _compare(binary, app, env, _wire({"sources": list(observed.values())}), args, out)
        if (contains and contains not in out) or (absent and absent in out):
            raise AssertionError((words, out[:200]))
        count += 1

    for scope in SCOPES:
        observed[scope] = _observation(scope, roots[scope], "Run fx:dump.")
        run("fx:", contains=b"fx:dump\tRun fx:dump.\n")
        for word in ("", "--", "--format=", "--unknown"):
            run("fx:dump", word)
        observed[scope] = _observation(scope, roots[scope], None)
        run("fx:", absent=b"fx:dump")
    # Rebuild a fresh snapshot on every invocation, including replacement
    # and removal of the current highest-precedence owner.
    for scope in SCOPES:
        observed[scope] = _observation(scope, roots[scope], f"From {scope}.")
        run("fx:", contains=f"From {scope}.".encode())
    for scope in reversed(SCOPES):
        observed[scope] = _observation(scope, roots[scope], None)
        run("fx:")

    def declare(**claims):
        observed["app"] = _observation("app", roots["app"], "Run fx:dump.", claims=claims)

    declare(topLevelAlias=True, aliases=["fxtest", "fx:export"])
    run("fx", contains=b"fxtest")
    run("dum", contains=b"dump")
    run("fx:")
    run("fxtest", "--")
    run("fx:export", "--format=")
    declare(aliases=["plugin:missing", "meta", "help", "start", "db:reset"])
    for prefix in ("plugin:mis", "meta", "help", "start", "db:reset"):
        run(prefix, absent=b"Run fx:dump.")
    # A second owner competes for one alias. Its canonical ID also
    # supersedes the first owner's movable spelling.
    declare(aliases=["fxtest", "fx:other"])
    observed["user"] = _observation("user", roots["user"], "Other owner.", other=True,
                                    claims={"aliases": ["fxtest"]})
    run("fxte", contains=b"Other owner.")
    run("fx:other", contains=b"Other owner.")
    observed["user"] = _observation("user", roots["user"], None)
    run("fxte", contains=b"Run fx:dump.")
    declare(hidden=True, aliases=["fxtest"])
    run("fx:", absent=b"fx:dump")
    run("fxte", absent=b"fxtest")
    run("fx:dump", "--")
    run("fxtest", "--")

    def refuse(sources, args, status):
        result = subprocess.run([binary, *args], input=_wire({"sources": sources}), cwd=app,
                                env=env, capture_output=True, timeout=10)
        if (result.returncode, result.stdout, result.stderr) != (status, b"", b""):
            raise AssertionError((args, result.returncode, result.stdout[:100], result.stderr[:100]))

    sources = list(observed.values())
    for args in (("help", "fx:dump"), ("fx:dump", "--help"), ("fx:dump", "--help", "--format=json"),
                 ("fxtest", "--help"), ("fx:dump",)):
        refuse(sources, args, 2)
    complete = ("__internal:complete", "1", "bash", "1", "lando", "fx:")
    refuse(sources[:-1], complete, 1)
    refuse([sources[0], sources[0], sources[2]], complete, 1)
    refuse([{**sources[0], "root": "/elsewhere/plugins"}, *sources[1:]], complete, 1)
    declare(aliases=["--bad"])
    refuse(list(observed.values()), complete, 1)
    if count != 41:
        raise AssertionError(count)
    print(count, "exact comparisons and 9 refusals passed")
    check_documents(root, binary, roots)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("discovery", "source", "reference"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    verify_reference(args.source, args.reference)
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = Path(tmp).resolve()
        binary = stage(root, args.discovery)
        compare(root, binary, args.reference.resolve(strict=True))


if __name__ == "__main__":
    main()
