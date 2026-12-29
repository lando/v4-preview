"""Project pinned, inert build data only. Do not load a plugin or evaluate TypeScript."""
import argparse
import hashlib
import json
from pathlib import Path
import re

from project import literal, project

PIN = "7c70828b44396057f18f77623ab07e1d36984887e76821f0a07e7f022a5ff7c8"
PROFILE_COMMANDS = Path("plugins/service-lando/src/profile/commands")
PROFILE_PINS = {
    "list.ts": "ba0289c28cadb6c0cb5a9a6bdf5775f2d060d072704224f79539151b03559a4d",
    "limit.ts": "6bf248dffb52836807933f972a6f15ed8ac6ebd16ec8992a509bf8881edcfcb5",
}
SCHEMAS = {
    "profile:list": ("plugins/service-lando/src/profile/schemas.ts", "ProfileListResult"),
    "profile:show": ("plugins/service-lando/src/profile/schemas.ts", "ProfileShowResult"),
    "db": ("plugins/sql/src/schemas.ts", "DbCommandResult"),
    "db:snapshots": ("plugins/sql/src/schemas.ts", "DbSnapshotsResult"),
    "db:creds:apply": ("sdk/src/services/database-credential-convergence.ts", "DatabaseCredentialConvergenceResult"),
    "schedule:list": ("plugins/schedule/src/schemas.ts", "ScheduleListResult"),
    "schedule:run": ("plugins/schedule/src/schemas.ts", "ScheduleRunResult"),
    "github-actions:list": ("plugins/github-actions/src/inspection-schema.ts", "WorkflowInspection"),
    "github-actions:plan": ("plugins/github-actions/src/plan-schema.ts", "WorkflowPlanReport"),
}


def result_keys(root, command):
    # JSON Schema sorts properties. Recover declaration order from the source
    # and require exactly the same keys in the generated command schema.
    path, name = SCHEMAS[command if command in SCHEMAS else command.split(":")[0]]
    body = (root / path).read_text().split("export const " + name + " = Schema.Struct({", 1)[1].split("\n})", 1)[0]
    keys = re.findall(r"^  (\w+):", body, flags=re.M)
    schema = root / "core/dist/command-schemas" / (command.replace(":", "-") + ".json")
    properties = json.loads(schema.read_text())["properties"]
    if not keys or sorted(keys) != sorted(properties) or "redactionTokens" in keys:
        raise ValueError(f"Unexpected result schema for {command}")
    return keys


def descriptors(root):
    data = (root / "core/src/cli/generated/bundled-command-descriptors.ts").read_bytes()
    if hashlib.sha256(data).hexdigest() != PIN:
        raise ValueError("Review the changed bundled command descriptors")
    body = data.decode().split("BundledCommandDescriptor[] = ", 1)[1].split("\n];", 1)[0] + "]"
    # Only unquoted keys and trailing commas differ from JSON for this pin.
    strings = r'"(?:[^"\\]|\\.)*"'
    body = re.sub(strings + r'|([A-Za-z_]\w*):|,(?=\s*[}\]])',
                  lambda m: json.dumps(m[1]) + ":" if m[1] else m[0].removeprefix(","), body)
    return json.loads(body)


def vector(values):
    return "[" + ", ".join(map(literal, values)) + "]"


def field(name, row):
    kind = row.get("valueType", row["type"])
    if kind not in ("string", "integer", "option", "boolean"):
        raise ValueError(kind)
    attrs = dict(name=name, kind=kind, description=row["description"])
    for key in ("required", "multiple", "stdio"):
        if row.get(key):
            attrs[key] = row[key]
    parts = [f"{key}: {literal(value)}" for key, value in attrs.items()]
    if "options" in row:
        parts.append("options: " + vector(row["options"]))
    return "                Parameter { " + ", ".join(parts) + " },"


def profile_list_limit(root, row):
    sources = {}
    for name, pin in PROFILE_PINS.items():
        data = (root / PROFILE_COMMANDS / name).read_bytes()
        if hashlib.sha256(data).hexdigest() != pin:
            raise ValueError(f"Review the changed profile:list constraint source {name}")
        sources[name] = data.decode()
    fallback, subject = re.search(r'flags: \{ limit: limitFlag\((\d+), "(\w+)"\) \}', sources["list.ts"]).groups()
    minimum, maximum = re.search(r"value < (\d+) \|\| value > (\w+)", sources["limit.ts"]).groups()
    maximum = re.search(rf"const {re.escape(maximum)} = (\d+);", sources["limit.ts"])[1]
    if not 0 < int(minimum) <= int(fallback) <= int(maximum) <= 2**53 - 1:
        raise ValueError("Invalid profile:list limit bounds")
    flag = row["flags"]["limit"]
    if (list(row["flags"]) != ["limit"] or row["args"] or row["pluginName"] != "@lando/service-lando"
            or flag.get("valueType") != "integer" or flag["type"] != "number"
            or flag["description"] != f"Number of {subject} to show, {minimum} to {maximum}."
            or flag.get("parse") is not True
            or flag.keys() != {"type", "valueType", "description", "parse"}):
        raise ValueError("Review the changed profile:list limit descriptor")
    parameter = field("limit", flag).strip().removesuffix(",")
    return [
        "priv fn profile_list_limit() -> ProfileListLimit {",
        "    ProfileListLimit {",
        f"        parameter: {parameter},",
        f"        minimum: {minimum}, maximum: {maximum}, fallback: {fallback},",
        "    }",
        "}",
        "",
    ]


def generate(root):
    owners = {cmd["id"]: (p["name"], cmd) for p in project() for cmd in p["commands"]}
    lines = ["namespace sdk", "", "// Generated by command_inputs.py from the pinned offline reference.",
             "priv fn inputs(id: str) -> CommandInputs fails { DiscoveryError } {"]
    limit = []
    for row in descriptors(root):
        command = row["id"]
        owner, cmd = owners.pop(command)
        policy = row.get("destructive", "unspecified")
        if policy == {"acknowledgeWith": "yes"}:
            policy = "acknowledge-yes"
        if (row["source"] != "bundled" or owner != row["pluginName"] or cmd["summary"] != row["summary"]
                or policy != cmd["policy"] or row.get("mcpAllowed", False) != cmd["mcp_eligible"]):
            raise ValueError(command)
        lines += [f"    if id == {literal(command)} {{", "        return CommandInputs {",
                  "            owner: " + literal(owner), "            flags: ["]
        if command == "profile:list":
            limit = profile_list_limit(root, row)
            lines.append("                profile_list_limit().parameter,")
        else:
            lines.extend(field(k, v) for k, v in row["flags"].items())
        lines += ["            ]", "            args: ["]
        lines.extend(field(k, v) for k, v in row["args"].items())
        lines += ["            ]", "            streaming: " + literal(row.get("streamingMode") == "live"),
                  "            result_keys: " + vector(result_keys(root, command)), "        }", "    }"]
    if owners:
        raise ValueError(f"Missing commands {owners.keys()}")
    return "\n".join(lines + ["    fail .UnknownContribution", "}", ""] + limit)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Clean code-generated reference root")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    content = generate(args.source)
    path = Path(__file__).with_name("inputs.blood")
    if args.check:
        if path.read_text() != content:
            raise SystemExit("Stale command metadata")
    else:
        path.write_text(content)
