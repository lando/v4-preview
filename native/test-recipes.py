"""Separate full stock description comparisons from native-only preview checks."""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from fixtures import environment, only_installation_lock, snapshot
from smoke import ROOT, invoke, run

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
        return not out and (
            b"This operation is unavailable in the native preview." in err
            or b"Nonexistent flag:" in err
        )
    if err or not out:
        return False
    doc = json.loads(out)
    tag = doc.get("error", {}).get("_tag")
    return doc.get("ok") is False and tag in ("NativeUnsupportedError", "UnknownCliFlagError") and "result" not in doc


def description(row, fmt, reference, *, eligible=True, files=(), name="synthetic app",
                link=None, overrides=None, flags=(), boundary=True, content="", parent_layer=None):
    args = ["recipes:describe", row["id"], "--format=" + fmt, *flags]
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = Path(tmp)
        if boundary:
            (root / ".lando.stop").touch()
        if parent_layer:
            (root / parent_layer).touch()
        cwd = root / name
        cwd.mkdir()
        env = environment(tmp) | (overrides or {})
        for file in files:
            path = cwd / file
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_text(content)
        if link:
            target = cwd / link
            target.parent.mkdir(exist_ok=True, parents=True)
            target.symlink_to(root / "home")

        before = snapshot(root)
        actual = run(CLI, args, cwd, env)
        after = snapshot(root)
        changed_as_expected = before == after if flags else only_installation_lock(
            before, after, Path(env["LANDO_USER_DATA_ROOT"]).relative_to(root),
        )
        require(changed_as_expected, f"Description changed fixture: {args}")
        if not eligible:
            require(unsupported(actual, fmt) and b"synthetic-private" not in b"".join(actual[1:]),
                    f"Expected refusal: {args}, {files}, {name}, {link}")
        if reference:
            expected = run(reference, args, cwd, env)
            require(expected[0] == 0 and expected[1] and not expected[2], f"Reference failed: {args}, {files}")
            if eligible:
                require(actual == expected, f"Description mismatch: {args}, {files}")
        if not eligible:
            return

    code, out, err = actual
    require(code == 0 and out and not err, f"Description failed: {args}, {files}")
    conflicts = [f for f in (".lando.yml", ".lando.ts") if f in files]
    readiness = "conflict" if conflicts else "ready"
    if fmt == "text":
        require(("readiness: " + readiness).encode() in out, f"Missing readiness: {args}")
        return
    result = json.loads(out)["result"]
    require(all(result[k] == v for k, v in row.items()), f"Metadata changed: {args}")
    require(result["readiness"] == readiness and result["initializable"] and result["historyEligible"]
            and result["missingAnswers"] == [] and result["conflicts"] == conflicts, f"Bad readiness: {args}")
    preview = result["preview"]
    skipped = row["files"] if set(files).intersection(row["files"]) else []
    require(preview["conflicts"] == conflicts and preview["skippedScaffold"] == skipped,
            f"Bad conflicts or skipped files: {args}")
    if row["id"] == "node-ts":
        require('{{ default(env.LANDO_NODE_VERSION, "lts") }}' in preview["landofile"]
                and '{{ default(env.LOG_LEVEL, "info") }}' in preview["landofile"],
                "Node preparation must preserve environment expressions")
    if row["id"] == "wordpress":
        require('WP_HOME: "{{ service.url }}"' in preview["landofile"],
                "WordPress preparation must preserve the deferred route")
    data = preview["landofile"].encode()
    app_name = re.sub("[^a-z0-9]+", "-", name.lower()).strip("-")
    require(f"\nname: {app_name}\n".encode() in data and preview["outputs"][0] == {
        "destination": ".lando.yml", "mode": 420, "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
        "bytes": len(data)}, f"Invalid Landofile output: {args}")
    require([o["destination"] for o in preview["outputs"][1:]] == ([] if skipped else row["files"]),
            f"Unexpected scaffold outputs: {args}")


def descriptions(rows, reference):
    defaults = json.loads((ROOT / "recipe_defaults.json").read_text())
    eligible = {item["id"] for item in defaults}
    require(eligible == rows.keys() and len(defaults) == 28,
            "Invalid bundled defaults")
    for row in rows.values():
        for fmt in ("json", "text"):
            description(row, fmt, reference)
    label = "exact" if reference else "checked locally without --baseline"
    print(f"Stock full JSON/text: {2 * len(eligible)} {label}")

    empty = rows["empty"]
    for fmt in ("json", "text"):
        description(empty, fmt, reference, files=(".lando.yml",))
    description(rows["eleventy"], "json", reference, boundary=False, files=(".lando.yml",),
                content="name: existing-project\nservices:\n  site: {type: compose, image: nginx:stable}\n")
    # A lone TypeScript Landofile takes the host approval path before preparation.
    refusals = [
        {"boundary": False}, {"files": (".lando.yml",), "content": "name: synthetic-private\n"},
        {"files": (".lando.yml", ".lando.ts")}, {"files": (".lando.ts",)}, {"link": ".lando.yml"}, {"link": ".lando.ts"},
        {"name": "global"}, {"name": "secret-token"}, {"name": "true"}, {"name": "null"},
        {"overrides": {"LANDO_CONFIG__ROUTER__HTTP_PORT": "invalid"}}, {"flags": ("--unknown=synthetic-private",)},
    ]
    refusals.extend({"parent_layer": f".lando{layer}.{ext}"}
                    for layer in ("", ".user", ".local", ".base", ".dist", ".upstream") for ext in ("yml", "ts"))
    for case in refusals:
        description(empty, "json", None, eligible=False, **case)
    # Vary the name independently of the acceptance fixtures. These recipes
    # also interpolate it into auxiliary files with separate output digests.
    for recipe in ("node-postgres", "hugo", "eleventy", "mean"):
        description(rows[recipe], "json", reference, name="second-project")
    for recipe, file in (("mean", "package.json"), ("mean", "server.js"), ("rails", "Gemfile")):
        description(rows[recipe], "json", reference, files=(file,))
        description(rows[recipe], "json", None, eligible=False, link=file)
    # A deferred runtime graph does not prevent preparation or hide conflicts.
    for recipe in ("node-ts", "wordpress"):
        description(rows[recipe], "json", reference, files=(".lando.yml",))
        description(rows[recipe], "json", None, eligible=False, boundary=False)
        description(rows[recipe], "json", reference, overrides={"LOG_LEVEL": "synthetic-private"})
    # Exercise name expansion in both the Landofile and a second output.
    for name in ("...Alpha", "Beta...", " ---MiXed--- ", "...MiXed_-.  words___", "yes-no", "a" * 40):
        description(rows["node-postgres"], "json", reference, name=name)
    # The reference quotes implicit YAML scalars and rewrites numeric slugs.
    # Until the same encoding is supported, never emit a different digest.
    for name in ("TRUE", "...False--", "null", "OFF", "On", "Yes", "no", "Y", "N",
                 "00123", "1e3", "2025-12-31", "...", "a" * 41):
        description(empty, "json", reference, eligible=False, name=name)
    hugo = rows["hugo"]
    for files in [("hugo.toml",), ("layouts/home.html",), ("archetypes/default.md",),
                  ("content/_index.md",), ("layouts/list.html", "layouts/baseof.html"),
                  ("layouts/unrelated.html",), (".lando.yml", "layouts/single.html")]:
        description(hugo, "json", reference, files=files)
    for link in ("layouts", "content", "layouts/home.html", "archetypes/default.md"):
        description(hugo, "json", None, eligible=False, link=link)
    description(hugo, "json", None, eligible=False, files=("layouts",))
    description(hugo, "json", None, eligible=False, files=("hugo.toml",), link="content")
    print("Checked regular Landofile conflict, applicable scaffold skips and unsafe input refusals")


def build_oracle(work):
    binary = work / "planner-inspect"
    subprocess.run([str(ROOT / "planner/build-tool.sh"), str(binary)], cwd=ROOT, check=True)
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
    descriptions(rows, reference)


if __name__ == "__main__":
    main()
