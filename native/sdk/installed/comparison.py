"""Compare inert registry snapshots with discovery by a trusted compiled reference."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from fixtures import environment

SCOPES = ("system", "user", "app")
IDENTITY = {"name": "@example/fx", "version": "1.0.0"}
HELP = ("help", "--all")
COMPLETE = ("__internal:complete", "1", "bash", "1", "lando", "fx:")
INVENTORY = ("help", "--format=json")


def _wire(data):
    return json.dumps(data, separators=(",", ":")).encode()


def _observation(scope, root, summary, extra=False, *, other=False, claims=None):
    # Fixed synthetic paths only. The registry is data, never a source of paths to open.
    plugins = root / "plugins"
    identity = {**IDENTITY, "name": "@example/other"} if other else IDENTITY
    package = plugins / ("@example-other" if other else "@example-fx")
    plugins.mkdir(parents=True, exist_ok=True)
    registry = {}
    packages = []
    if summary is not None:
        package.mkdir(exist_ok=True)
        commands = [{"id": "fx:other" if other else "fx:dump", "summary": summary, **(claims or {})}]
        if extra:
            commands.append({"id": "fx:abc", "summary": "A second command."})
        descriptor = {**identity, "api": 4, "entry": "index.ts", "contributes": {"commands": commands}}
        body = json.dumps({**identity, "landoPlugin": descriptor})
        (package / "package.json").write_text(body)
        registry[identity["name"]] = {**identity, "path": str(package)}
        packages.append({"path": str(package), "body": body})
    # On unregister, leave package.json in place. It must no longer contribute.
    raw = json.dumps(registry)
    (plugins / "registry.json").write_text(raw)
    return {"scope": scope, "root": str(plugins), "registry": raw, "packages": packages}


def _snapshot(scope, roots, summary, extra=False):
    sources = [_observation(scope, roots[scope], summary, extra)]
    sources.extend(_observation(s, roots[s], None) for s in SCOPES if s != scope)
    return _wire({"sources": sources})


def _read(reference, app, env, args):
    result = subprocess.run([reference, *args], cwd=app, env=env, input=b"", capture_output=True, timeout=20)
    if result.returncode or result.stderr or not result.stdout:
        raise AssertionError((args, result.returncode, result.stderr[:500]))
    return result.stdout


def _baseline(reference, app, env, scope, summary, extra=False):
    expected = {args: _read(reference, app, env, args) for args in (HELP, COMPLETE, INVENTORY)}
    rows = [row for row in json.loads(expected.pop(INVENTORY))["result"]["all"]
            if row["source"] == "plugin" and row["provenance"] in SCOPES]
    wanted = [] if summary is None else [("fx:dump", scope, summary)]
    if extra:
        wanted.insert(0, ("fx:abc", scope, "A second command."))
    if [(r["canonicalId"], r["provenance"], r["summary"]) for r in rows] != wanted:
        raise AssertionError((scope, summary, rows))
    for args, out in expected.items():
        if (b"fx:dump" in out) != bool(rows) or (rows and summary.encode() not in out):
            raise AssertionError((scope, args, summary))
    expected[("__internal:metadata",)] = _wire(rows) + b"\n"
    return expected


def _compare(binary, app, env, data, args, out):
    result = subprocess.run([binary, *args], cwd=app, env=env, input=data, capture_output=True, timeout=10)
    if (result.returncode, result.stdout, result.stderr) != (0, out, b""):
        i = next((i for i, (a, b) in enumerate(zip(out, result.stdout)) if a != b),
                 min(len(out), len(result.stdout)))
        raise AssertionError((args, result.returncode, result.stderr[:500],
                              i, out[i:i+150], result.stdout[i:i+150]))


def _fixture(tmp):
    env = environment(tmp)
    app = Path(tmp, "synthetic app")
    app.mkdir()
    (app / ".lando.yml").write_text("name: demo\n")
    roots = {"system": Path(env["LANDO_SYSTEM_PLUGIN_ROOT"]), "user": Path(env["LANDO_USER_DATA_ROOT"]),
             "app": app / ".lando"}
    return env, app, roots


def _unregister(binary, reference):
    # acceptance/next_cases.py at 2f8a06084, registry edit immediately before step 2.
    hit = b"lando-completion 1 none\nfx:dump\tRun fx:dump.\n"
    with tempfile.TemporaryDirectory() as tmp:
        env, app, roots = _fixture(tmp)
        data = _snapshot("app", roots, "Run fx:dump.")
        package = app / ".lando/plugins/@example-fx/package.json"
        original = package.read_bytes()
        for step, args in enumerate((HELP, COMPLETE, COMPLETE, HELP)):
            if step == 2:
                data = _snapshot("app", roots, None)
            out = _read(reference, app, env, args)
            if (b"fx:dump" in out) != (step < 2):
                raise AssertionError((step, out[:500]))
            if args == COMPLETE and out != (hit if step == 1 else b"lando-completion 1 none\n"):
                raise AssertionError((step, out[:500]))
            _compare(binary, app, env, data, args, out)
            if package.read_bytes() != original or (package.parent / "index.ts").exists():
                raise AssertionError("Unexpected package change")


def check(binary: Path, reference: Path) -> None:
    binary, reference = binary.resolve(strict=True), reference.resolve(strict=True)
    for scope in SCOPES:
        with tempfile.TemporaryDirectory() as tmp:
            env, app, roots = _fixture(tmp)
            for summary in (None, "Run fx:dump.", "New fx:dump.", None):
                data = _snapshot(scope, roots, summary)
                for args, out in _baseline(reference, app, env, scope, summary).items():
                    _compare(binary, app, env, data, args, out)
    with tempfile.TemporaryDirectory() as tmp:
        env, app, roots = _fixture(tmp)
        observed = {s: _observation(s, roots[s], f"From {s}.") for s in SCOPES}
        for scope in reversed(SCOPES):
            data = _wire({"sources": list(reversed(observed.values()))})
            for args, out in _baseline(reference, app, env, scope, f"From {scope}.").items():
                _compare(binary, app, env, data, args, out)
            observed[scope] = _observation(scope, roots[scope], None)
    with tempfile.TemporaryDirectory() as tmp:
        env, app, roots = _fixture(tmp)
        summary = "Run fx:dump."
        data = _snapshot("app", roots, summary, extra=True)
        for args, out in _baseline(reference, app, env, "app", summary, extra=True).items():
            _compare(binary, app, env, data, args, out)
    _unregister(binary, reference)
    print("36 exact help/completion and 16 projected metadata comparisons passed")
