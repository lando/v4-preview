"""Separate full stock description comparisons from native-only preview checks."""
import argparse
from collections import Counter
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

from fixtures import environment
from smoke import ROOT, invoke

CLI = ROOT / "dist/lando"
DESCRIBE = "meta:recipes:describe"
STATUS = {"selectable": "conclusive", "preview": "preview", "unavailable": "refused"}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def unsupported(response, fmt="json"):
    code, out, err = response
    if code != 2:
        return False
    if fmt == "text":
        return not out and b"This operation is unavailable in the native preview." in err
    if err or not out:
        return False
    doc = json.loads(out)
    return doc.get("ok") is False and doc["error"]["_tag"] == "NativeUnsupportedError" and "result" not in doc


def descriptions(rows, reference):
    counts = Counter()
    for row in rows:
        for fmt in ("json", "text"):
            args = ["recipes:describe", row["id"], "--format=" + fmt]
            actual = invoke(CLI, args)
            if reference:
                expected = invoke(reference, args)
                code, out, err = expected
                require(code == 0 and out and not err, f"Reference failed: {args}")
                if fmt == "json":
                    result = json.loads(out)["result"]
                    require("readiness" in result and all(result[k] == v for k, v in row.items()),
                            f"Reference metadata changed: {args}")
                else:
                    require(b"readiness:" in out, f"Missing reference readiness: {args}")
                if actual == expected:
                    counts["exact"] += 1
                    continue
            if unsupported(actual, fmt):
                counts["refused"] += 1
            else:
                counts["mismatch"] += 1
                print("Unexpected full description response:", *args)
    if reference:
        print(f"Stock full JSON/text: {counts['exact']} exact, {counts['refused']} refused, "
              f"{counts['mismatch']} mismatches")
    else:
        print("Skipped 56 reference comparisons (no --baseline)")
    require(counts["refused"] == 56, "Full descriptions must refuse until readiness is implemented")


def build_oracle(work):
    for source in (ROOT / "app").glob("*.blood"):
        shutil.copyfile(source, work / source.name)
    binary = work / "inspect"
    subprocess.run([ROOT / ".local/blood/blood", "--frozen", "build", "app.main", "--release", "-o", binary],
                   cwd=work, check=True)
    return binary


def oracle(binary, request, status=0):
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        p = subprocess.run([binary], input=json.dumps(request).encode(), cwd=tmp, env=environment(tmp),
                           timeout=20, capture_output=True)
    require(p.returncode == status, f"app.main exit {p.returncode} for {request}")
    if not p.stdout:
        require(status == 2 and p.stderr.strip() == b'"Unsupported"', f"Missing view for {request}")
        return None
    require(not p.stderr, f"Unexpected app.main diagnostics for {request}")
    return json.loads(p.stdout)


def projections(reference):
    keys = ("id title description version source tags prompts files initializable readiness "
            "conflicts missingAnswers historyEligible preview").split()
    for flag, reason in [("--json", None), ("--json=abc", "unknown_key"), ("--json=id,id", "duplicate_key")]:
        args = ["recipes:describe", "hugo", flag]
        actual = invoke(CLI, args)
        code, out, err = actual
        require(code == int(bool(reason)) and not err, f"Projection failed: {flag}")
        doc = json.loads(out)
        if reason:
            error = doc["error"]
            require(error["_tag"] == "JsonProjectionError" and error["reason"] == reason
                    and error["available"] == keys, f"Wrong projection error: {flag}")
        else:
            require(doc == keys, "Wrong description keys")
        if reference:
            require(actual == invoke(reference, args), f"Projection mismatch: {flag}")
    for fmt in ("text", "table", "ndjson"):
        args = ["recipes:describe", "hugo", "--json=id", "--format=" + fmt]
        response = invoke(CLI, args)
        require(response[0] == 2 and b"format_conflict" in response[1], f"Expected conflict: {fmt}")
        if reference:
            require(response == invoke(reference, args), f"Conflict mismatch: {fmt}")
    print("Description keys and projection errors: 6 checked" + (" against reference" if reference else ""))


def inspect(args, status, expected, command=DESCRIBE):
    code, out, err = invoke(CLI, args, {"LANDO_NODE_VERSION": "synthetic-private", "LOG_LEVEL": "synthetic-private"})
    require(code == status and not err, f"Unexpected exit {code} or stderr: {args}")
    doc = json.loads(out)
    expected = {"scope": "bundled-defaults", **expected}
    if "preview" in expected:
        # The independent executable shares app types. Guard against both
        # serializers acquiring unreviewed fields at the same time.
        view = expected["preview"]
        require(set(view) == {"conclusive", "requirements", "primary", "services"}, "Changed preview shape")
        for service in view["services"]:
            require(set(service) == set(("name typeId artifact port readyProbe dependencies mounts appSteps "
                                         "artifactSteps framework disableEndpoints").split()), "Changed service shape")
            for mount in service["mounts"]:
                require(set(mount) == {"kind", "target", "readOnly"}, "Changed mount shape")
            for edge in service["dependencies"]:
                require(set(edge) == {"service", "condition", "required"}, "Changed dependency shape")
    for item in expected.get("recipes", [expected.get("preview", expected)]):
        for req in item["requirements"]:
            require(set(req) == {"service", "field", "adapter"}, "Changed requirement shape")
    require(doc == {"apiVersion": "v4", "command": command, "ok": True, "result": expected,
                    "warnings": [], "deprecations": []}, f"Preview mismatch: {args}")


def previews(rows, binary):
    catalog = oracle(binary, {"catalog": True})
    require([item["id"] for item in catalog] == list(rows), "Bundled recipe order changed")
    listing = []
    for item in catalog:
        name = item["id"]
        row = rows[name]
        status = STATUS[item["status"]]
        listing.append(item | {"title": row["title"], "status": status})
        code = 0 if status == "conclusive" else 2
        view = oracle(binary, {"recipeId": name}, code)
        result = row | {"status": status}
        if status == "refused":
            require(name == "node-ts" and view is None, f"Unexpected refusal: {name}")
            result["requirements"] = item["requirements"]
        else:
            require(view and view["conclusive"] is (code == 0), f"Inconsistent app.main: {name}")
            result["preview"] = view
        inspect(["recipes:describe", name, "--preview", "--format=json"], code, result)
    counts = Counter(row["status"] for row in listing)
    require(counts == {"conclusive": 13, "preview": 14, "refused": 1}, f"Unexpected statuses: {counts}")
    inspect(["recipes", "--preview", "-j"], 0, {"recipes": listing}, "meta:recipes:list")
    print("Native preview vs app.main: 28 descriptions (13 conclusive, 14 preview, 1 refused) and list")

    code, out, err = invoke(CLI, ["recipes", "describe", "laravel", "--preview", "--format=yaml"])
    require(code == 2 and not err and b"scope: bundled-defaults" in out and b"status: preview" in out
            and b"adapter: credentials" in out and b"readiness:" not in out, "Incorrect YAML preview")
    node = ["recipes:describe", "node-ts", "--preview", "--format=json"]
    observations = {"LANDO_NODE_VERSION": {"present": True, "value": "24"},
                    "LOG_LEVEL": {"present": True, "value": "info"}}
    for flags, inputs in [(["--empty-environment"], {"emptyEnvironment": True}),
                          (["--node-version=24", "--node-log-level=info"], {"environment": observations})]:
        view = oracle(binary, {"recipeId": "node-ts", **inputs})
        inspect(node + flags, 2, rows["node-ts"] | {"status": "preview", "preview": view})

    invalid = [
        node + ["--node-version=24"], node + ["--node-log-level=info"],
        node + ["--node-version=24", "--node-log-level=synthetic-private"],
        node + ["--node-version=synthetic-private", "--node-log-level=info"],
        node + ["--empty-environment", "--node-version=24", "--node-log-level=info"],
        node + ["--unknown=synthetic-private"],
        ["recipes:describe", "hugo", "--preview", "--empty-environment", "-j"],
        ["recipes:describe", "--preview", "-j"],
    ]
    for args in invalid:
        response = invoke(CLI, args)
        require(unsupported(response) and b"synthetic-private" not in response[1], f"Unsafe preview: {args}")
    print(f"Explicit Node previews: 2, unsupported input controls: {len(invalid)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    reference = options.baseline.resolve(strict=True) if options.baseline else None
    catalog = json.loads((ROOT / "recipe_catalog.json").read_text())
    rows = {row["id"]: row for row in catalog}
    require(len(rows) == len(catalog) == 28, "Expected 28 distinct stock recipes")
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        previews(rows, build_oracle(Path(tmp)))
    projections(reference)
    descriptions(catalog, reference)


if __name__ == "__main__":
    main()
