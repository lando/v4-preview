"""Compare resolved help without acquiring or loading installed plugin code."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SDK = HERE.parents[1]
sys.path[:0] = [str(SDK), str(HERE.parent), str(SDK.parent / "acceptance")]
from command_inputs import descriptors
from compare import execute
from compare_metadata import verify_reference
from comparison import SCOPES, _fixture, _snapshot
from project import project, literal
from controls import reference_ok
from next_cases import next_cases

SOURCE = "48d4e918701ed311fcef13826167c09619fdc4f2"
VERSION = "4.0.0-dev+48d4e9187"
BUN = "323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def compile_renderer(root, source, bun, env):
    if digest(bun.read_bytes()) != BUN:
        raise ValueError("Expected pinned Linux x64 Bun 1.5.0 for the reference only")
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip() != SOURCE:
        raise ValueError("Wrong reference source")
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=source):
        raise ValueError("Modified reference")
    oracle = root / "oracle"
    template = (HERE / "oracle.ts.in").read_text()
    (root / "oracle.ts").write_text(template.replace("SOURCE/", json.dumps(str(source))[1:-1] + "/"))
    subprocess.run([bun, "build", "--no-install", "--compile", "--define=__LANDO_CORE_VERSION__=" + json.dumps(VERSION),
                    "oracle.ts", "--outfile", oracle], cwd=root, env=env, check=True, timeout=120)
    return oracle


def fields(items):
    return [dict(name=name, kind=item.get("valueType", item["type"]), description=item["description"],
                 **{k: item[k] for k in ("required", "options", "multiple", "stdio") if k in item})
            for name, item in items.items()]


def record(row, version, manifest=""):
    policy = row.get("destructive", "unspecified")
    if policy == {"acknowledgeWith": "yes"}:
        policy = "acknowledge-yes"
    # Pinned projection omits defaults. Reconcile the declarations in
    # service-lando/src/profile/commands and sql/src/commands on revision changes.
    defaults = {}
    if row["source"] == "bundled":
        defaults = {"yes": False, "recovery": False, "preview": False, "any-series": False}
        if row["id"] in ("profile:list", "profile:show"):
            defaults["limit"] = 20 if row["id"] == "profile:list" else 25
        if row["id"] == "db:snapshots:prune":
            defaults["keep-latest"] = 3
    return dict(api=1, id=row["id"], owner=row["pluginName"], provenance=row["source"],
                version=version, manifest=manifest, summary=row["summary"], policy=policy,
                streaming=row.get("streamingMode") == "live", flags=fields(row["flags"]), args=fields(row["args"]),
                defaults=[dict(name=k, value=defaults[k]) for k in row["flags"] if k in defaults])


def synthetic(roots, scope, rich):
    summary = "Check the output." if rich else "Run fx:dump."
    wire = _snapshot(scope, roots, summary)
    package = json.loads(wire)["sources"][0]["packages"][0]["body"]
    flags = {"check": dict(type="boolean", description="Check first."),
             "mode": dict(type="string", description="Mode.", options=["full", "short"])} if rich else {}
    args = {"file": dict(type="string", description="Output.", required=True)} if rich else {}
    row = dict(id="fx:dump", summary=summary, pluginName="@example/fx", source=scope, flags=flags, args=args)
    return wire, record(row, "1.0.0", digest(package.encode())), dict(
        id=row["id"], plugin=row["pluginName"], summary=summary, scope=scope, flags=flags, args=args)


def build(root, rows, *, playback=None):
    sdk, probe = root / "sdk", root / "probe"
    sdk.mkdir()
    probe.mkdir()
    for path in SDK.glob("*.blood"):
        shutil.copy(path, sdk)
    shutil.copy(HERE / "descriptor.blood.in", sdk / "descriptor.blood")
    if playback is None:
        shutil.copy(HERE / "main.blood.in", probe / "main.blood")
    else:
        shutil.copy(HERE / "playback.blood.in", probe / "main.blood")
        (probe / "cases.blood").write_text(playback)
    commands = json.loads((SDK.parent / "catalog.json").read_text())["commands"]
    occupied = sorted({name for command in commands for name in command} | {"help"})
    code = ["namespace sdk", f"priv fn reference_version() -> str {{ {literal(VERSION)} }}",
            f"priv fn occupied() -> Vec<str> {{ {json.dumps(occupied)} }}",
            "priv fn reviewed(id: str, digest: str) -> str fails { DiscoveryError } {"]
    for wire, spec in rows:
        text = json.dumps(spec, separators=(",", ":"))
        code.append(f'    if id == {literal(spec["id"])} && digest == "{digest(wire)}" {{ return {literal(text)} }}')
    code.extend(["    fail .Unavailable", "}"])
    (sdk / "pins.blood").write_text("\n".join(code))
    (root / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["probe", "sdk"] }')
    (probe / "package.blood").write_text(
        'Package { name: "probe", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }] }')
    binary = root / "help"
    for args in (["lint"], ["build", "probe.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], check=True, cwd=root)
    return binary


def bundled(source):
    versions = {p["name"]: p["version"] for p in project()}
    return [(b"", record(row, versions[row["pluginName"]])) for row in descriptors(source)]


def invoke(binary, args, wire, app, env):
    result = subprocess.run([binary, *args], cwd=app, input=wire, env=env, capture_output=True, timeout=15)
    return result.returncode, result.stdout, result.stderr


def compare(actual, expected, label, machine=False):
    if expected[0] or not expected[1] or expected[2]:
        raise AssertionError((label, "invalid control", expected[0], expected[2][:250]))
    if machine:
        if (actual[0] or actual[2] or
                json.loads(actual[1])["result"]["target"]["implementation"] != "discovered" or
                json.loads(expected[1])["result"]["target"]["implementation"] != "validated"):
            raise AssertionError((label, "unexpected implementation status"))
        expected = (0, expected[1].replace(b'"implementation":"validated"', b'"implementation":"discovered"', 1), b"")
    if actual != expected:
        a, b = actual[1], expected[1]
        i = next((i for i, pair in enumerate(zip(a, b)) if pair[0] != pair[1]), min(len(a), len(b)))
        raise AssertionError((label, actual[0], actual[2][:100], i, a[i:i+130], b[i:i+130]))


def check_reference(binary, baseline, rows, app, env):
    count = 0
    for wire, spec in rows:
        name = spec["id"]
        for args in ((name, "--help"), (name, "-h"), (name, "--help", "--format=json"), ("help", name, "--format=json")):
            expected = execute(baseline, " ".join(args), None, True)
            compare(invoke(binary, args, wire, app, env), expected, args, "--format=json" in args)
            count += 1
    print(count // 2, "exact bundled text and", count // 2, "bundled JSON projections passed")


def check_renderer(binary, renderer, cases, app, env, source):
    controls = {}
    for case in next_cases({"recipes": [], "templates": []}, source):
        if case.plugin and case.name.endswith(("/direct", "/alias", "/json")):
            controls[case.plugin, case.steps[0][0]] = case
    if len(controls) != 9:
        raise AssertionError("Review changed installed-help controls")
    count = 0
    for wire, spec, row in cases:
        name = spec["id"]
        for fmt in ("text", "json"):
            data = json.dumps({**row, "format": fmt}).encode()
            expected = invoke(renderer, (), data, app, env)
            suffix = ("--format=json",) if fmt == "json" else ()
            for args in ((name, "--help", *suffix), ("help", name, *suffix)):
                actual = invoke(binary, args, wire, app, env)
                compare(actual, expected, (row["scope"], args), fmt == "json")
                key = row["scope"], " ".join(args)
                if not row["flags"] and key in controls:
                    case = controls.pop(key)
                    for code, out, err in (actual, expected):
                        if not reference_ok(case, 0, dict(code=code, stdout=out, stderr=err)):
                            raise AssertionError(("invalid installed-help control", key))
                count += 1
    if controls:
        raise AssertionError(("missing controls", list(controls)))
    print(count // 2, "exact inert renderer text and", count // 2, "inert JSON projections passed")


def conflicts(wire, spec):
    # These requests match reviewed() but disagree with the descriptor.
    mismatches = dict(api=2, owner="@example/other", version="1.0.1", provenance="user",
                      summary="Wrong.", manifest="0" * 64)
    for i, (field, value) in enumerate(mismatches.items()):
        changed = wire + b" " * (i + 1)
        yield changed, {**spec, field: value}


def refusals(binary, wire, app, env, incompatible):
    count = 0

    def reject(args, data):
        nonlocal count
        if invoke(binary, args, data, app, env) != (2, b"", b""):
            raise AssertionError(("expected refusal", args))
        count += 1

    for args in ((), ("fx:dump",), ("fx:dump", "--json"), ("fx:dump", "--help", "--format=yaml"),
                 ("help", "fx"), ("help", "dump"), ("help", "db:reset"), ("other:dump", "-h"),
                 ("fx:dump", "--help", "--yes"), ("help", "fx:dump", "--format=json", "--debug")):
        reject(args, wire)
    for data in (b"", b"{}", b" " * 65537, b"\xff", wire + b"{}", wire[:-1],
                 wire.replace(b"Run fx:dump.", b"New fx:dump."), wire.replace(b"1.0.0", b"1.0.1"),
                 wire.replace(b"@example/fx", b"@example/zz"), wire.replace(b"index.ts", b"other.ts"),
                 wire.replace(b"fx:dump", b"fx:show"), wire.replace(b"/plugins", b"/removed")):
        if data == wire:
            raise AssertionError("Mutation had no effect")
        reject(("fx:dump", "--help", "--format=json"), data)
    for data, _ in incompatible:
        reject(("fx:dump", "--help"), data)
    print(count, "refusals passed")


def gate(root, opts, binary, rows, env):
    # Run only canonical bundled help cases. The installed suite imports
    # index.ts in the reference and is deliberately excluded.
    stage = root / "stage"
    notices = stage / "licenses/blood"
    notices.mkdir(parents=True)
    for name in ("LICENSE", "THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt"):
        shutil.copy(Path(shutil.which("blood")).resolve().parent / name, notices)
    shutil.copy(binary, stage / "lando")
    pattern = "^help/(" + "|".join(re.escape(s["id"]) for _, s in rows) + ")$"
    out = root / "report"
    tools = {**env, "PATH": os.pathsep.join((str(opts.bun.parent), env["PATH"]))}
    subprocess.run([sys.executable, "-B", SDK.parent / "acceptance/gate.py", opts.source, opts.baseline.parent,
                    stage, out, "--suite", "legacy", "--select", pattern, "--check", "selected", "--samples", "1"],
                   check=True, env=tools, cwd=root)
    report = json.loads((out / "report.json").read_text())
    if report["counts"].get("pass") != len(rows):
        raise AssertionError(report["counts"])
    print("Standalone probe selected gate", report["counts"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("source", "baseline", "bun"):
        parser.add_argument(key, type=lambda name: Path(name).resolve(strict=True))
    opts = parser.parse_args()
    verify_reference(opts.source, opts.baseline)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        env, app, roots = _fixture(tmp)
        renderer = compile_renderer(root, opts.source, opts.bun, env)
        for script in ("playback.py", "authored.py"):
            subprocess.run([sys.executable, "-B", HERE / script, renderer], check=True)
        rows = bundled(opts.source)
        cases = [synthetic(roots, scope, rich) for scope in SCOPES for rich in (False, True)]
        incompatible = list(conflicts(*cases[0][:2]))
        binary = build(root, rows + [(wire, spec) for wire, spec, _ in cases] + incompatible)
        refusals(binary, cases[0][0], app, env, incompatible)
        check_renderer(binary, renderer, cases, app, env, opts.source)
        check_reference(binary, opts.baseline, rows, app, env)
        gate(root, opts, binary, rows, env)


if __name__ == "__main__":
    main()
