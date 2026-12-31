"""Compare native global app plans and installation state with stored reference plans."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "global/fixtures"
PLACEMENT_FIXTURES = ROOT / "global/placement-fixtures"
# Stored plans use this root; each run plans in its own folder and moves them there.
STORED_ROOT = "/srv/lando"

HOST_USER = {"os": "linux", "user": "aaron", "uid": "1000", "gid": "1000", "arch": "x64"}


def normalize(value):
    if isinstance(value, dict):
        return {key: ("<resolvedAt>" if key == "resolvedAt" else normalize(item)) for key, item in value.items()}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    return value


def diff_paths(expected, actual, diffs, path=""):
    if expected == actual:
        return
    if type(expected) is not type(actual):
        diffs.append(path or "/")
        return
    if isinstance(expected, dict):
        for key in sorted(set(expected) | set(actual)):
            child = f"{path}/{key}" if path else f"/{key}"
            if key not in expected:
                diffs.append(child + " (extra)")
            elif key not in actual:
                diffs.append(child + " (missing)")
            else:
                diff_paths(expected[key], actual[key], diffs, child)
    elif isinstance(expected, list):
        if len(expected) != len(actual):
            diffs.append(f"{path} (length {len(expected)} != {len(actual)})")
            return
        for index, (left, right) in enumerate(zip(expected, actual)):
            diff_paths(left, right, diffs, f"{path}[{index}]")
    elif expected != actual:
        diffs.append(path)


def request_for(base, action="plan"):
    return {
        "action": action,
        "root": str(base / "data/global"),
        "dataRoot": str(base / "data"),
        "confRoot": str(base / "conf"),
        "home": str(base / "home"),
        "host": {**HOST_USER, "home": str(base / "home")},
    }


def prepare_dirs(base, ssh_keys=False):
    for folder in ["data/global", "conf", "cache", "home", "plugins"]:
        (base / folder).mkdir(parents=True, exist_ok=True)
    if ssh_keys:
        (base / "home/.ssh").mkdir(parents=True, exist_ok=True)


def owner_key(root):
    return hashlib.sha256(f"owner\0{root}".encode()).hexdigest()


def data_token(root):
    return hashlib.sha256(f"data-root\0{root}".encode()).hexdigest()[:16]


def stored_reference(fixture, base):
    stored = f"{STORED_ROOT}/{fixture.name}"
    text = (fixture / "reference.json").read_text()
    for old, new in [
        (owner_key(f"{stored}/data/global"), owner_key(f"{base}/data/global")),
        (data_token(f"{stored}/data"), data_token(f"{base}/data")),
        (stored, str(base)),
    ]:
        text = text.replace(old, new)
    return json.loads(text)


def state_text(source, base):
    """A stored state file for base. The digest line of .lando.dist.yml covers the text below it."""
    text = source.read_text().replace("@@BASE@@", str(base))
    head, marker, rest = text.partition("# lando-global-dist-sha256: ")
    if not marker:
        return text
    body = rest.partition("\n")[2]
    return f"{head}{marker}{hashlib.sha256(body.encode()).hexdigest()}\n{body}"


def run_tool(tool, request):
    return subprocess.run([str(tool)], input=json.dumps(request).encode(), capture_output=True, timeout=120)


def write_state(base, fixture):
    mapping = {
        ".lando.dist.yml": base / "data/global/.lando.dist.yml",
        ".lando.yml": base / "data/global/.lando.yml",
        "global.config.yml": base / "conf/global.config.yml",
    }
    for name, target in mapping.items():
        source = fixture / "state" / name
        if not source.is_file():
            continue
        target.write_text(state_text(source, base))


def check_install(tool, base, fixture):
    result = run_tool(tool, request_for(base, "install"))
    if result.returncode != 0:
        raise SystemExit(f"install failed: {result.returncode} {result.stderr.decode()!r}")
    payload = json.loads(result.stdout)
    expected = {
        "paths": {
            "root": str(base / "data/global"),
            "distLandofile": str(base / "data/global/.lando.dist.yml"),
            "userLandofile": str(base / "data/global/.lando.yml"),
        },
        "dist": {
            "path": str(base / "data/global/.lando.dist.yml"),
            "status": "created",
            "serviceIds": ["mailpit", "ssh-agent", "traefik", "traefik-diagnostics"],
        },
        "userLandofileCreated": True,
    }
    if payload != expected:
        raise SystemExit(f"install result differs:\n{json.dumps(payload, indent=2)}\n{json.dumps(expected, indent=2)}")
    for name, path in [
        (".lando.dist.yml", base / "data/global/.lando.dist.yml"),
        (".lando.yml", base / "data/global/.lando.yml"),
        ("global.config.yml", base / "conf/global.config.yml"),
    ]:
        if path.read_text() != state_text(fixture / "state" / name, base):
            raise SystemExit(f"installed {name} differs from the reference file")
    for directory in ["data/ssh", "data/global/proxy-traefik/dynamic"]:
        path = base / directory
        if not path.is_dir() or path.is_symlink():
            raise SystemExit(f"installed bind source directory missing: {directory}")



def applied_record(root, provider, scratch=False):
    return {
        "id": "global",
        "name": "global",
        "slug": "global",
        "root": root,
        "identity": {
            "appRoot": root,
            "ownerKey": owner_key(root),
        },
        "provider": provider,
        "services": {},
        "routes": [],
        "stores": [],
        "fileSync": [],
        "metadata": {"resolvedAt": "2026-01-01T00:00:00.000Z", "source": root + "/.lando.yml", "runtime": 4},
        "extensions": {"@lando/core/scratch": {}} if scratch else {},
    }


def write_envelope(path, version, data, written_by="4.0.0-dev"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"version": version, "writtenBy": written_by, "data": data}, indent=2))


def seed_placement(base, case):
    for folder in ["data/global", "real/global", "conf", "cache", "home", "plugins"]:
        (base / folder).mkdir(parents=True, exist_ok=True)
    symlink = bool(case.get("symlink"))
    if symlink:
        os.symlink(str(base / "real"), str(base / "link"))
    data_base = base / "real" if symlink else base / "data"
    root_path = str(data_base / "global")
    if case.get("landofile"):
        (data_base / "global/.lando.yml").write_text(case["landofile"])
    if case.get("config"):
        (base / "conf/config.yml").write_text(case["config"])
    kind = case.get("kind", "plan")
    for provider in case.get("providers", []):
        target = data_base / "plugin-state" / f"@lando/provider-{provider}" / "applied-plans/global.json"
        if kind == "plan":
            write_envelope(target, 28, applied_record(root_path, provider, bool(case.get("scratch"))))
        elif kind == "damaged":
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("{ not json")
        elif kind == "newer":
            write_envelope(target, 29, {}, "lando/9.9.9")
    for provider in case.get("owners", []):
        key = owner_key(root_path)
        identity = {
            "nativeName": "lando-global-test",
            "appId": "global",
            "appRoot": root_path,
            "ownerKey": key,
            "providerId": provider,
            "kind": "volume",
            "volumeClass": "data",
            "volumeScope": "global",
        }
        digest = hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        resource = dict(identity)
        resource["identityDigest"] = digest
        inventory = {
            "appRoot": root_path,
            "ownerKey": key,
            "providerId": provider,
            "appIds": ["global"],
            "groups": [{"resources": [resource]}],
        }
        target = data_base / "plugin-state" / f"@lando/provider-{provider}" / "resource-ownership" / f"{key}.json"
        write_envelope(target, 4, inventory)


def check_placement(tool, parent):
    cases = json.loads((PLACEMENT_FIXTURES / "cases.json").read_text())
    for case in cases:
        name = case["name"]
        base = parent / name
        seed_placement(base, case)
        symlink = bool(case.get("symlink"))
        root = str((base / "link/global") if symlink else (base / "data/global"))
        data_root = str(base / "link") if symlink else str(base / "data")
        expected = json.loads((PLACEMENT_FIXTURES / f"{name}.json").read_text().replace("@@BASE@@", str(base)))
        env = {
            "HOME": str(base / "home"),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "LANDO_USER_CONF_ROOT": str(base / "conf"),
            "LANDO_USER_DATA_ROOT": data_root,
            "LANDO_USER_CACHE_ROOT": str(base / "cache"),
            "LANDO_SYSTEM_PLUGIN_ROOT": str(base / "plugins"),
            "XDG_RUNTIME_DIR": "/run/user/1000",
            "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
            "TERM": "dumb",
            "LANG": "C.UTF-8",
        }
        env.update(case.get("env", {}))
        for query in ["observe", "create"]:
            request = {
                "action": "placement",
                "query": query,
                "root": root,
                "dataRoot": data_root,
                "confRoot": str(base / "conf"),
                "home": str(base / "home"),
                "host": {**HOST_USER, "home": str(base / "home")},
            }
            result = subprocess.run([str(tool)], input=json.dumps(request).encode(), env=env, capture_output=True, timeout=120)
            if result.returncode == 0:
                actual = {"ok": True, **json.loads(result.stdout)}
            else:
                lines = [line for line in result.stderr.decode().splitlines() if line.strip()]
                actual = {"ok": False, "error": json.loads(lines[-1]) if lines else {}}
            if actual != expected[query]:
                raise SystemExit(
                    f"placement {name} {query} differs:\nactual={json.dumps(actual, indent=2)}\nexpected={json.dumps(expected[query], indent=2)}"
                )
    print(f"{len(cases)} global placement scenarios passed")

def main():
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        tool = Path(tmp) / "global-tool"
        subprocess.run(
            [str(ROOT / ".local/blood/blood"), "--frozen", "build", "globaltool.main", "--release", "-o", str(tool)],
            cwd=ROOT,
            check=True,
        )
        cases = sorted(path for path in FIXTURES.iterdir() if path.is_dir())
        for fixture in cases:
            name = fixture.name
            meta = json.loads((fixture / "case.json").read_text())
            base = Path(tmp) / name
            reference = stored_reference(fixture, base)
            prepare_dirs(base, ssh_keys=bool(meta.get("sshKeys")))
            if name == "default":
                check_install(tool, base, fixture)
            else:
                write_state(base, fixture)
            result = run_tool(tool, request_for(base, "plan"))
            if reference.get("ok"):
                if result.returncode != 0:
                    raise SystemExit(f"{name}: native refused: {result.stderr.decode()!r}")
                actual = json.loads(result.stdout)
                diffs = []
                diff_paths(normalize(reference["plan"]), normalize(actual), diffs)
                if diffs:
                    raise SystemExit(f"{name}: {len(diffs)} plan differences; first: {diffs[:6]}")
            else:
                expected_error = reference["error"]
                if result.returncode == 0:
                    raise SystemExit(f"{name}: native accepted a refused scenario")
                lines = [line for line in result.stderr.decode().splitlines() if line.strip()]
                actual_error = json.loads(lines[-1]) if lines else {}
                if actual_error.get("_tag") != expected_error.get("_tag"):
                    raise SystemExit(f"{name}: refused by {actual_error.get('_tag')!r}, expected {expected_error.get('_tag')!r}")
                if expected_error.get("_tag") == "GlobalAppError":
                    for field in ("message", "remediation", "operation"):
                        if expected_error.get(field) != actual_error.get(field):
                            raise SystemExit(f"{name}: error {field} differs: {actual_error.get(field)!r} != {expected_error.get(field)!r}")
        print(f"{len(cases)} global scenarios passed")
        check_placement(tool, Path(tmp) / "placement")


if __name__ == "__main__":
    main()
