# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""From repo root, pipe getJsonSchema("AppPlan") as JSON to this generator."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Final


type Json = dict[str, Json] | list[Json] | str | int | float | bool | None
type Schema = dict[str, Json]

NAMES: Final = {
    "AppPlanServicesValue": "ServicePlan",
    "AppPlanStores": "DataStorePlan",
    "AppPlanRoutes": "RoutePlan",
    "AppPlanNetworking": "NetworkingPlan",
    "AppPlanMetadata": "PlanMetadata",
    "AppPlanIdentity": "AppIdentity",
    "AppPlanRouter": "RouterPlan",
    "AppPlanRequires": "GlobalRequirements",
    "AppPlanFileSync": "FileSyncPlan",
    "AppPlanFileSyncPolicy": "FileSyncPolicy",
    "FileSyncPolicyServicesValue": "FileSyncServicePolicy",
    "NetworkingPlanPerAppBridge": "PerAppBridgePlan",
    "NetworkingPlanSharedNetworkMembership": "SharedNetworkMembershipPlan",
    "NetworkingPlanAuthoredNetworks": "AuthoredNetworkPlan",
    "RoutePlanBackend": "RouteBackend",
    "RoutePlanEndpoint": "RouteEndpoint",
    "RoutePlanFilters": "RouteFilter",
    "ServicePlanArtifact": "Artifact",
    "ServicePlanCommand": "CommandSpec",
    "ServicePlanEntrypoint": "CommandSpec",
    "ServicePlanMounts": "MountPlan",
    "ServicePlanEndpoints": "EndpointPlan",
    "ServicePlanHealthcheck": "HealthcheckPlan",
    "ServicePlanReadiness": "HealthcheckPlan",
    "HealthcheckPlanCommand": "CommandSpec",
    "ServicePlanHostAliases": "HostAliasPlan",
    "ServicePlanDependsOn": "DependencyPlan",
    "ServicePlanRoutes": "RouteRef",
    "ServicePlanLogSources": "LogSource",
    "ServicePlanCerts": "CertificatePlan",
    "ServicePlanMetadata": "PlanMetadata",
    "FileSyncSessionSpecTarget": "FileSyncSessionTarget",
    "FileSyncSessionSpecApp": "AppRef",
    "EnvironmentValue": "EnvironmentValue",
    "Environment_1Value": "EnvironmentValue",
    "ServiceCredsPassword": "EnvironmentValue",
    "ServiceCredsRootPassword": "EnvironmentValue",
    "BoundTextParts": "BoundTextPart",
    "RouteTextParts": "RouteTextPart",
    "SecretFileSourceValueValue": "SecretFileValue",
    "ServiceDataVersionSeriesUpgrade": "ServiceDataUpgrade",
}
TAGS: Final = {
    "Artifact": "kind",
    "EndpointPlan": "kind",
    "EnvironmentValue": "_tag",
    "FileSyncSessionTarget": "_tag",
    "ListenerAuthority": "owner",
    "LogSource": "strategy",
    "MountPlan": "type",
    "RouteFilter": "kind",
    "SecretFileSource": "kind",
    "SecretFileValue": "_tag",
    "ServiceHomePlan": "state",
    "ServiceProcessUser": "source",
    "VolumeRootInitialization": "owner",
}
VARIANTS: Final = {
    "Artifact": ("Ref", "Build", "InlineBuild"),
    "CommandSpec": ("Shell", "Argv"),
    "CompiledEventStep": (
        "Shell", "Command", "Task", "Lando", "DeferredCommand", "DeferredCommandFlag",
        "DeferredTask", "DeferredLando", "LoopCommand", "LoopTask", "LoopLando", "LoopDeferredCommand",
    ),
    "EndpointPlan": ("Internal", "Unix", "Published"),
    "EventForSelector": ("Values", "Var", "Matrix", "Sources", "Generates"),
    "LogSource": ("File", "Console"),
    "ServiceDataVersionRecord": ("Pattern", "InnodbDictionaryHeader"),
    "ServiceDataUpgrade": ("Marker", "Migration"),
}
PAYLOADS: Final = {
    "ArtifactRef": "ArtifactRef",
    "ArtifactBuild": "ArtifactBuildSpec",
    "ArtifactInlineBuild": "InlineArtifactBuildSpec",
    "MountPlanBind": "BindMountPlan",
    "MountPlanVolume": "VolumeMountPlan",
    "MountPlanTmpfs": "TmpfsMountPlan",
    "MountPlanInline": "InlineMountPlan",
}
PRIMITIVES: Final = {"string": "str", "boolean": "bool", "integer": "i64", "number": "f64"}
KINDS: Final = {"string": "Str", "boolean": "Bool", "number": "Number", "integer": "Number", "array": "Array"}
RESERVED: Final = {"type", "for", "if", "ref", "from", "as", "loop", "test", "move", "default", "requires"}


def schema(value: Json) -> Schema:
    assert isinstance(value, dict)
    return value


def entries(value: Json) -> list[Json]:
    assert isinstance(value, list)
    return value


def text(value: Json) -> str:
    assert isinstance(value, str)
    return value


def camel(word: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in re.split(r"[-_]", word))


def field_name(word: str) -> str:
    snake = re.sub(r"(?<=[a-z0-9])[A-Z]", lambda m: "_" + m[0], word).lower()
    return "r#" + snake if snake in RESERVED else snake


def literal(value: Json) -> str:
    return json.dumps(value, ensure_ascii=True)


def variant(value: Json) -> str:
    match value:
        case True:
            return "Yes"
        case False:
            return "No"
        case int():
            return f"V{value}"
        case str():
            return camel(value)
        case _:
            raise GenerationError(f"No Blood variant for {value!r}")


class GenerationError(Exception):
    """The reference emits a shape with no declared Blood projection."""


class Generator:
    """Project the wire schema into declarations and typed codecs."""

    def __init__(self, defs: Schema) -> None:
        self.defs = defs
        self.models: dict[str, str] = {}
        self.codecs: dict[str, str] = {}

    def resolve(self, shape: Schema) -> tuple[Schema, str]:
        if "$ref" not in shape and "type" not in shape and "allOf" in shape:
            first, *_ = entries(shape["allOf"])
            shape = schema(first)
        if "$ref" not in shape:
            return shape, ""
        name = text(shape["$ref"]).rsplit("/", 1)[-1]
        return schema(self.defs[name]), re.sub(r"_\d+$", "", name)

    def project(self, shape: Schema, hint: str) -> str:
        shape, ref = self.resolve(shape)
        name = ref or NAMES.get(hint, hint)
        if name in self.models and shape.get("type") != "array":
            return name
        if "anyOf" in shape:
            members = [schema(m) for m in entries(shape["anyOf"])]
            if len(members) == 2 and members[1].get("type") == "null":
                return f"Option<{self.project(members[0], name)}>"
            self.union(name, members)
        elif "enum" in shape:
            self.literals(name, shape)
        else:
            match shape.get("type"):
                case "object" if "properties" in shape:
                    self.record(name, shape)
                case "object":
                    extra = shape.get("additionalProperties", {})
                    return f"Map<str, {self.project(schema(extra), name + 'Value')}>"
                case "array":
                    item = self.project(schema(shape["items"]), name)
                    return f"Vec<{item}>"
                case "string" | "boolean" | "integer" | "number" as kind:
                    return PRIMITIVES[kind]
                case None if not shape:
                    return "std.json.Value"
                case _:
                    raise GenerationError(f"{name}: unsupported shape {shape}")
        return name

    def codec(self, name: str, read: str, write: str) -> None:
        self.codecs[name] = (
            f"impl Wire for {name} {{\n"
            f"    fn read(n: std.json.DocNode) -> {name} fails {{ DecodeError }} {{\n{read}\n    }}\n"
            f"    fn write(x: {name}, mut w: std.json.Writer) {{\n{write}\n    }}\n"
            "}"
        )

    def literals(self, name: str, shape: Schema) -> None:
        values = entries(shape["enum"])
        self.models[name] = f"@derive(Copy, Eq, Show)\npub enum {name} {{ {', '.join(map(variant, values))} }}"
        match shape["type"]:
            case "number":
                typ, writer = "i64", "i64"
            case "boolean":
                typ, writer = "bool", "bool"
            case "string":
                typ, writer = "str", "str"
            case _:
                raise GenerationError(f"{name}: unsupported literal type")
        read = "\n".join(f"            {literal(v)} => .{variant(v)}," for v in values)
        write = "\n".join(f"            .{variant(v)} => w.{writer}({literal(v)})," for v in values)
        fallback = "" if typ == "bool" and len(values) == 2 else (
            f"\n            _ => fail error(.InvalidValue, {literal(' | '.join(map(str, values)))}),"
        )
        self.codec(name, f"        match Wire.read<{typ}>(n)? {{\n{read}{fallback}\n        }}",
                   f"        match x {{\n{write}\n        }}")

    def record(self, name: str, shape: Schema, fixed: Schema | None = None) -> None:
        fixed = fixed or {}
        props = schema(shape["properties"])
        required = entries(shape.get("required", []))
        fields: list[str] = []
        reads: list[str] = []
        writes: list[str] = []
        allowed_keys: list[str] = []
        for key, value in props.items():
            value = schema(value)
            if "not" in value:
                continue
            k = literal(key)
            allowed_keys.append(k)
            if key in fixed:
                constant = fixed[key]
                typ = "bool" if constant is True else "str"
                reads.append(f"        require_literal(n, {k}, {literal(constant)})?")
                writes.append(f"        w.field_{typ}({k}, {literal(constant)})")
                continue
            typ = "ResolvedAt" if key == "resolvedAt" else self.project(value, name + camel(key))
            field = field_name(key)
            call = "read_key" if key in required else "optional_key"
            wire = "write_key" if key in required else "write_optional"
            fields.append(f"    pub {field}: {typ if key in required else f'Option<{typ}> = .None'},")
            reads.append(f"        let {field} = {call}<{typ}>(n, {k})?")
            writes.append(f"        {wire}(mut w, {k}, x.{field})")
        if name == "ServicePlan":
            allowed_keys.extend(map(literal, ("connection", "nonSqlCreds", "sqlite")))
            fields.append("    pub database: Option<ServiceDatabase> = .None,")
            reads.append("        let database = read_database(n)?")
            writes.append("        write_database(mut w, x.database)")
        keys = ", ".join(allowed_keys)
        self.models[name] = f"pub struct {name} {{\n" + "\n".join(fields) + "\n}"
        members = ", ".join(f.split(":")[0].split()[-1] for f in fields)
        read = [f"        check_object(n, [{keys}])?", *reads, f"        {name} {{ {members} }}"]
        write = ["        w.begin_object()", *writes, "        w.end_object()"]
        self.codec(name, "\n".join(read), "\n".join(write))

    def union(self, name: str, members: list[Schema]) -> None:
        if name == "ServicePlan":
            base, creds, sqlite = members
            for branch, field in ((base, "connection"), (creds, "nonSqlCreds"), (sqlite, "sqlite")):
                self.project(schema(schema(branch["properties"])[field]), camel(field))
            omitted = {"connection", "nonSqlCreds", "sqlite"}
            self.record(name, {**base, "properties": {
                k: v for k, v in schema(base["properties"]).items() if k not in omitted
            }})
            return
        tag = TAGS.get(name, "")
        parts = [self.union_member(name, member, tag, index) for index, member in enumerate(members)]
        self.models[name] = f"pub enum {name} {{\n" + "\n".join(
            f"    {label} {{ value: {typ} }}," for label, typ, _ in parts
        ) + "\n}"
        self.codec(name, self.union_reader(name, parts, tag), "\n".join([
            "        match x {",
            *(f"            .{label}(value) => Wire.write(value, mut w)," for label, _, _ in parts),
            "        }",
        ]))

    def union_member(self, name: str, member: Schema, tag: str, index: int) -> tuple[str, str, Schema]:
        body, ref = self.resolve(member)
        kind = text(body["type"])
        props = schema(body.get("properties", {}))
        tags = entries(schema(props.get(tag, {})).get("enum", []))
        overrides = VARIANTS.get(name)
        if overrides:
            label = overrides[index]
        elif ref:
            label = ref
        elif tags:
            label = variant(tags[0])
        elif kind == "array":
            element = schema(body["items"]).get("type")
            label = camel(text(element)) + "List" if isinstance(element, str) else "List"
        else:
            label = camel(kind)
        hint = name + label
        if ref or kind != "object":
            typ = self.project(member, name if kind == "array" and "anyOf" not in schema(body["items"]) else hint)
        else:
            typ = PAYLOADS.get(hint, hint)
            fixed = {key: values[0] for key in entries(body.get("required", []))
                     if isinstance(key, str) and len(values := entries(schema(props[key]).get("enum", []))) == 1}
            self.record(typ, body, fixed)
        return label, typ, body

    def union_reader(self, name: str, parts: list[tuple[str, str, Schema]], tag: str) -> str:
        read: list[str] = []
        objects: list[tuple[str, str, Schema]] = []
        arrays = [p for p in parts if p[2]["type"] == "array"]
        for label, typ, body in parts:
            kind = text(body["type"])
            if kind == "object":
                objects.append((label, typ, body))
            elif kind != "array" or len(arrays) == 1:
                read.append(f"        if n.kind() is .{KINDS[kind]} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
        if len(arrays) > 1:
            for label, typ, _ in arrays[:-1]:
                read.append(f"        if (try Wire.read<{typ}>(n)) is .Ok(value) {{ return .{label}(value) }}")
            label, typ, _ = arrays[-1]
            read.append(f"        if n.is_array() {{ return .{label}(Wire.read<{typ}>(n)?) }}")
        if objects:
            read.append('        if !n.is_object() { fail error(.WrongType, "object") }')
        if tag:
            k = literal(tag)
            read.append(f"        let tag = read_key<str>(n, {k})?")
            for label, typ, body in objects:
                values = entries(schema(schema(body["properties"])[tag])["enum"])
                condition = " || ".join(f"tag == {literal(v)}" for v in values)
                if name == "Artifact" and label == "Build":
                    condition += ' && n.get("specInline").is_none()'
                if name == "EndpointPlan" and label == "Internal":
                    condition += ' && optional_key<str>(n, "protocol")? != .Some("unix")'
                read.append(f"        if {condition} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
            read.append(f'        fail at_key(error(.UnknownDiscriminator, "known {name} discriminator"), {k})')
        elif len(objects) == 1:
            label, typ, _ = objects[0]
            read.append(f"        .{label}(Wire.read<{typ}>(n)?)")
        elif objects:
            self.select_shape(name, objects, read)
        else:
            read.append(f'        fail error(.WrongType, "{name}")')
        return "\n".join(read)

    def select_shape(self, name: str, objects: list[tuple[str, str, Schema]], read: list[str]) -> None:
        if name == "ServiceDataVersionRecord":
            a, b = objects
            read.append(f'        if n.get("format").is_some() {{ return .{b[0]}(Wire.read<{b[1]}>(n)?) }}')
            read.append(f"        .{a[0]}(Wire.read<{a[1]}>(n)?)")
            return
        for label, typ, body in sorted(objects, key=lambda p: -len(entries(p[2].get("required", [])))):
            props = schema(body["properties"])
            conditions = [f"n.get({literal(k)}).is_some()" for k in entries(body["required"])]
            if name == "CompiledEventStep" and "defer" in entries(body["required"]):
                mode = schema(props["defer"])["type"]
                conditions.append(f'field_is(n, "defer", .{KINDS[text(mode)]})')
            read.append(f"        if {' && '.join(conditions)} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
        read.append(f'        fail error(.InvalidValue, "valid {name} shape")')


def main() -> None:
    root = schema(json.load(sys.stdin))
    gen = Generator(schema(root["$defs"]))
    gen.project(root, "AppPlan")
    out = Path(__file__).resolve().parent
    for dest, definitions in (("types.blood", gen.models), ("wire.blood", gen.codecs)):
        (out / dest).write_text(
            "// Generated by generate.py from the ordered SDK JSON Schema.\n"
            "// allow: SIZE_OK - generated wire declarations.\n"
            "namespace plan\n\n" + "\n\n".join(definitions.values()) + "\n",
            encoding="utf-8",
        )


if __name__ == "__main__":
    main()
