"""Independent controls for the compiled reference and the native index contract."""

import json
import re
from hashlib import sha256

from next_cases import selector_ok

# Blood 0.0.26 distribution notices, also shipped by the prototype.
NOTICES = {
    "LICENSE": "b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021",
    "THIRD-PARTY-NOTICES.md": "0920dac6e3c806e9d752e8ce3a78fa1b67db77ad0dd921880f85cd349963d9d5",
    "UNICODE-LICENSE.txt": "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96",
}


def missing_notices(install):
    files = install["files"]
    return [
        name
        for name, expected in NOTICES.items()
        if files.get("licenses/blood/" + name, {}).get("sha256") != expected
    ]


def index_matches(data, app, task):
    try:
        record = json.loads(data)
        manifest = record["manifest"]
        names = {entry["name"] for entry in manifest["tasks"]}
        return (
            record["version"] == "4.0.0-dev+48d4e9187"
            and record["root"] == str(app)
            and re.fullmatch("[0-9a-f]{64}", record["observed"]) is not None
            and re.fullmatch("[0-9a-f]{64}", record["proof"]) is not None
            and manifest["name"] == "demo"
            and manifest["services"] == ["db", "web"]
            and names.intersection({"lint", "lintnew"}) == {task}
        )
    except (KeyError, TypeError, ValueError):
        return False


def corrupt_tooling(root, app, side):
    suffix = sha256(str(app).encode()).hexdigest()[:12]
    filename = "commands.bin" if side == "reference" else "commands.v1.json"
    path = root / "home/cache/apps" / f"tooling-{suffix}" / filename
    if path.resolve() != path or not path.is_file():
        return False
    path.write_bytes(b"{}")
    return True


def index_files(root, app, task):
    suffix = sha256(str(app).encode()).hexdigest()[:12]
    base = root / "home/cache/apps"
    result = {}
    for prefix in ("demo", "tooling"):
        path = base / f"{prefix}-{suffix}/commands.v1.json"
        if path.is_file() and not path.is_symlink() and path.stat().st_size <= 1048576:
            data = path.read_bytes()
            result[prefix] = {
                "mode": path.stat().st_mode & 0o777,
                "bytes": len(data),
                "sha256": sha256(data).hexdigest(),
                "matches": index_matches(data, app, task),
            }
    return result


def valid_indexes(files):
    return (
        set(files) == {"demo", "tooling"}
        and files["demo"] == files["tooling"]
        and all(
            entry["matches"] and entry["mode"] == 0o600 and 0 < entry["bytes"] <= 1048576
            for entry in files.values()
        )
    )


def refused(step):
    return (
        b"NativeUnsupportedError" in step["stdout"]
        or b"This operation is unavailable in the native preview." in step["stderr"]
    )


def reference_ok(case, i, step):
    """Check the intended branch, even if both binaries return identical bytes."""
    command, code = case.steps[i]
    out = step["stdout"]
    if step["code"] != code or refused(step):
        return False
    if case.name.startswith("selector/"):
        try:
            return not step["stderr"] and selector_ok(case.name, out)
        except (KeyError, TypeError, ValueError, IndexError, AttributeError):
            return False
    if not (out or step["stderr"]):
        return False
    if i in case.replies:
        return out == case.replies[i] and not step["stderr"]
    if command.startswith("__internal:complete") and not code:
        return out.startswith(b"lando-completion 1 ") and not step["stderr"]
    if case.name.startswith("script/"):
        shell = case.name.split("/")[1]
        name = "powershell" if shell == "pwsh" else shell
        return f"# lando completion 1 {name}".encode() in out.splitlines()[:2]
    if case.name == "installed/app/unregister" and i == 3:
        return b"lando help --all" in out and b"fx:dump" not in out and not step["stderr"]
    if case.plugin and "--format=json" not in command:
        usage = b"lando help --all" if command == "help --all" else b"lando fx:dump"
        return b"Run fx:dump." in out and usage in out and not step["stderr"]
    if case.name.startswith("catalog/"):
        parts = case.name.split("/")
        if len(parts) == 2:
            return b"empty" in out and b"astro" in out
        return (
            parts[2].encode() in out
            and (b"Source: bundled template" if parts[1] == "templates" else b"/recipe.yml") in out
        )
    if "--format=json" not in command:
        return True
    try:
        envelope = json.loads(out)
        if envelope["apiVersion"] != "v4":
            return False
        if case.name.startswith("lint/"):
            # A completed lint operation can have violations and exit 1.
            return envelope["ok"] is True and envelope["result"]["valid"] is (code == 0)
        if envelope["ok"] is not (code == 0):
            return False
        if code:
            tag = envelope["error"]["_tag"]
            if case.name.startswith("strict/"):
                field = case.name.split("/")[1]
                if field == "version":
                    return tag == "LandofileParseError" and "semver range" in envelope["error"]["message"]
                paths = {
                    "docs": ["tooling", "demo", "deprecated", "docsUrl"],
                    "probe": ["services", "app", "healthcheck", "url"],
                    "git": ["services", "app", "build", "artifact", "sources", 0, "git"],
                    "cron": ["services", "app", "schedule", 0, "every"],
                }
                return tag == "LandofileWriteValidationError" and any(
                    issue["path"] == paths[field] for issue in envelope["error"]["issues"]
                )
            expected = {
                "validate/schema": "LandofileWriteValidationError",
                "validate/syntax": "LandofileParseError",
                "validate/duplicate": "LandofileParseError",
            }
            return bool(tag) and tag == expected.get(case.name, tag)
        result = envelope["result"]
        family, name = case.name.split("/", 1)
        if family == "template":
            return result["status"] == "described" and result["template"]["id"] == name
        if family == "recipe":
            return result["id"] == name
        if family == "recipes":
            return len({recipe["id"] for recipe in result["recipes"]}) == 28
        if family == "installed":
            return envelope["command"] == "cli:help" and result["target"]["canonicalId"] == "fx:dump"
        if family in ("strict", "validate"):
            return result["valid"] is True and result["issues"] == []
        if case.name == "authored/merged":
            return result["source"] == "merged" and result["landofile"]["name"] == "demo-local"
        if case.name == "authored/raw":
            return result["source"] == "raw" and len(result["layers"]) == 2
        if case.name == "authored/path":
            return result == {"source": "merged", "path": "name", "value": "demo-local"}
        if command.startswith("app:cache:refresh"):
            return result["app"] == "demo" and result["commandsCompiled"] > 0
    except (KeyError, TypeError, ValueError):
        return False
    return True
