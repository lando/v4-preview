#!/usr/bin/env python3
"""Compare the native planner against oracle plans for bundled recipes and local fixtures."""
import hashlib, json, os, re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ORACLE = Path(os.environ.get("LANDO_ORACLE", os.environ["HOME"] + "/projects/core4-worktrees/bl-oracle"))
BINARY = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/tmp/opencode/planner/plan-tool")
RECIPES = os.environ.get("LANDO_ORACLE_RECIPES", "")
CA_OWNER = re.compile(r"(/certs/services/)[0-9a-f]{64}(/)")

HOST = {"os": "linux", "user": "aaron", "uid": "1000", "gid": "1000", "home": "/home/aaron", "arch": "x64"}
FIXED_TIME = "2026-01-01T00:00:00.000Z"

def normalize(value):
    if isinstance(value, dict):
        return {key: ("<resolvedAt>" if key == "resolvedAt" else normalize(item)) for key, item in value.items()}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    if isinstance(value, str):
        return CA_OWNER.sub(r"\1<OWNER>\2", value)
    return value

def diff_paths(expected, actual, diffs, path="", show=8):
    if expected == actual:
        return
    if type(expected) is not type(actual):
        diffs.append(path or "/")
        return
    if isinstance(expected, dict):
        for key in sorted(set(expected) | set(actual)):
            p = f"{path}/{key}" if path else f"/{key}"
            if key not in expected:
                diffs.append(p + " (extra)")
            elif key not in actual:
                diffs.append(p + " (missing)")
            else:
                diff_paths(expected[key], actual[key], diffs, p, show)
    elif isinstance(expected, list):
        if len(expected) != len(actual):
            diffs.append(f"{path} (length {len(expected)} != {len(actual)})")
            return
        for i, (e, a) in enumerate(zip(expected, actual)):
            diff_paths(e, a, diffs, f"{path}[{i}]", show)
    elif expected != actual:
        diffs.append(path)

def project_files(root, document=None, home=HOST["home"]):
    files = {}
    services = list((document or {}).get("services", {}).values())
    config = [os.path.normpath(path) for service in services for path in (service.get("configFiles") or {}).values() if path]
    for service in services:
        # A file at or above an excluded path keeps its host copy, so planning asks about each one.
        binds = [("", service["appMount"])] if isinstance(service.get("appMount"), dict) else []
        binds += [(m.get("source", ""), m) for m in service.get("mounts") or [] if isinstance(m, dict)]
        for source, bind in binds:
            for entry in bind.get("excludes") or []:
                path = os.path.normpath(Path(root) / os.path.expanduser(source) / entry.lstrip("/"))
                files[os.path.relpath(path, root) if path.startswith(f"{root}/") else path] = {"present": any(os.path.isfile(p) for p in (path, *map(str, Path(path).parents)))}
    # Planning reads each file a top-level config names, wherever it is.
    for entry in ((document or {}).get("configs") or {}).values():
        if entry.get("file"):
            path = os.path.normpath(Path(root) / re.sub(r"^~(?=/|$)", str(home), entry["file"]))
            files[os.path.relpath(path, root) if path.startswith(f"{root}/") else path] = {"present": os.path.isfile(path)}
    for name in config:
        for directory, folders, names in os.walk(Path(root) / name):
            at = os.path.relpath(directory, root)
            files[at] = {"present": False, "entries": sorted(folders + names)}
            config += [os.path.join(at, file) for file in names]
    for name in ("package.json", ".yarnrc.yml", ".nvmrc", "composer.json", *config):
        path = Path(root) / name
        if path.is_file() and path.resolve() == Path(root).resolve() / name:
            data = path.read_bytes()
            files[name] = {"present": True, "text": data.decode("utf-8", "replace"),
                           "sha256": hashlib.sha256(data).hexdigest()}
    return files

def corpus_input(recipe, document, root):
    # The reference ran with HOME beside its apps.
    home = root.parents[1] / "home"
    return {
        "document": document, "host": HOST | {"env_home": str(home)}, "appRoot": str(root),
        "dataRoot": str(ORACLE / "recipes" / "home" / ".local" / "share" / "lando"),
        "dataName": document.get("name", recipe), "resolvedAt": FIXED_TIME,
        "source": str(root / ".lando.yml"), "files": project_files(root, document, home),
    }

def fixture_input(fixture):
    captured = json.loads((fixture / "input.json").read_text())
    captured["host"] = HOST
    captured["loadRoot"] = str(HERE / "fixtures" / "apps" / fixture.name)
    return captured

def run_planner(payload, env=None):
    env = env or {"HOME": payload["host"].get("env_home", HOST["home"]), "PATH": os.environ["PATH"]}
    run = subprocess.run([str(BINARY)], input=json.dumps({"plan": payload}).encode(), env=env,
                         capture_output=True, timeout=120)
    return run.returncode, run.stdout.decode(), run.stderr.decode().strip()

def compare_case(name, payload, expected):
    code, out, err = run_planner(payload)
    if expected.get("ok") is False:
        want = (expected.get("error") or {}).get("_tag", "")
        got = err.strip('"')
        if err.startswith("{"):
            try:
                got = json.loads(err).get("tag", got)
            except Exception:
                pass
        if code == 0 or (want and got != want):
            return 1, [f"failure mismatch: exit {code}, stderr {got!r} != {want!r}"]
        return 1, []
    if code != 0:
        return 1, [f"planner exited {code}: {err[:240]}"]
    try:
        actual = json.loads(out)
    except Exception as error:
        return 1, [f"invalid planner JSON: {error}"]
    diffs = []
    diff_paths(normalize(expected["plan"]), normalize(actual), diffs)
    return len(diffs), diffs

def main():
    selected = set(RECIPES.split(",")) if RECIPES else None
    cases = []
    for file in sorted((ORACLE / "recipes" / "plans").glob("*.json")):
        if file.name.endswith(".init.json"):
            continue
        recipe = file.stem
        if selected and recipe not in selected:
            continue
        data = json.loads(file.read_text())
        root = ORACLE / "recipes" / "apps" / recipe
        payload = corpus_input(recipe, data["document"], root)
        cases.append((recipe, payload, data))
    fixtures = HERE / "fixtures"
    if fixtures.is_dir():
        for folder in sorted(fixtures.iterdir()):
            if not (folder / "plan.json").is_file():
                continue
            name = folder.name
            if selected and name not in selected:
                continue
            plan = json.loads((folder / "plan.json").read_text())
            payload = fixture_input(folder)
            cases.append((name, payload, plan))
    equal = 0
    for name, payload, expected in cases:
        count, diffs = compare_case(name, payload, expected)
        if count == 0:
            equal += 1
            print(f"{name}: EQUAL")
        else:
            shown = "; ".join(diffs[:6])
            print(f"{name}: DIFF ({count} differing paths; first: {shown})")
    print(f"\n{equal}/{len(cases)} cases equal")
    return 0 if equal == len(cases) else 1

if __name__ == "__main__":
    raise SystemExit(main())
