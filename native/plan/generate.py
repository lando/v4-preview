# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Run `bun native/plan/schema.ts | python3 native/plan/generate.py` from repo root."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from wire_constraints import field_checks, item_checks
from wire_names import NAMES, PAYLOADS, PRIMITIVES, TAGS, VARIANTS, camel, field_name
from wire_schema import GenerationError, Schema, WireSchema, entries, limits, literal, schema, text, variant
from wire_unions import literal_union, union_reader


class Generator:
    """Project the wire schema into declarations and typed codecs."""

    def __init__(self, defs: Schema) -> None:
        self.schema = WireSchema(defs)
        self.models: dict[str, str] = {}
        self.codecs: dict[str, str] = {}
        self.named_shapes: dict[str, str] = {}

    def resolve(self, shape: Schema) -> tuple[Schema, str]:
        shape = self.schema.normalize(shape)
        if "$ref" not in shape:
            return shape, ""
        name = text(shape["$ref"]).rsplit("/", 1)[-1]
        return self.schema.definition(name)

    def bind_name(self, name: str, shape: Schema) -> None:
        signature = self.schema.signature(shape)
        if self.named_shapes.setdefault(name, signature) != signature:
            raise GenerationError(f"{name} is reused for different wire shapes")

    def project(self, shape: Schema, hint: str) -> str:
        shape, ref = self.resolve(shape)
        name = ref or NAMES.get(hint, hint)
        if name == "HealthcheckPlan":
            self.record("HealthcheckWire", shape)
            return name
        if "anyOf" in shape and "type" not in shape:
            members = [schema(m) for m in entries(shape["anyOf"])]
            if len(members) == 2 and members[1].get("type") == "null":
                return f"Option<{self.project(members[0], name)}>"
            self.bind_name("ServicePlanUnion" if name == "ServicePlan" else name, shape)
            if name not in self.models:
                self.union(name, members)
        elif "enum" in shape:
            self.bind_name(name, shape)
            if name not in self.models:
                model, read, write = literal_union(name, shape)
                self.models[name] = model
                self.codec(name, read, write)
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

    def record(self, name: str, shape: Schema, fixed: Schema | None = None) -> None:
        self.bind_name(name, shape)
        if name in self.models:
            return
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
            owner = "AppPlan" if name == "AppliedAppPlan" and key != "engineIdentity" else name
            resolved, reference = self.resolve(value)
            bounds = limits(resolved)
            if key == "resolvedAt":
                typ = "ResolvedAt"
            elif bounds == "min: .Some(1.0), max: .Some(65535.0)" or (name, key) == ("HealthcheckWire", "port"):
                typ = "Port"
                bounds = ""
            elif (name, key) == ("RouteRef", "index"):
                typ = "u64"
            else:
                typ = self.project(value, owner + camel(key))
            field = field_name(key)
            call = "read_key" if key in required else "optional_key"
            wire = "write_key" if key in required else "write_optional"
            fields.append(f"    pub {field}: {typ if key in required else f'Option<{typ}> = .None'},")
            reads.append(f"        let {field} = {call}<{typ}>(n, {k})?")
            if bounds:
                reads.append(f"        check_field_limits(n, {k}, Limits {{ {bounds} }})?")
            reads.extend(field_checks(name, key, resolved, reference))
            if "items" in resolved:
                reads.extend(item_checks(key, self.resolve(schema(resolved["items"]))[0]))
            writes.append(f"        {wire}(mut w, {k}, x.{field})")
        if name == "ServicePlan":
            allowed_keys.extend(map(literal, ("connection", "nonSqlCreds", "sqlite")))
            fields.append("    pub database: Option<ServiceDatabase> = .None,")
            reads.append("        let database = read_database(n)?")
            writes.append("        write_database(mut w, x.database)")
        keys = ", ".join(allowed_keys)
        visibility = "priv" if name == "HealthcheckWire" else "pub"
        self.models[name] = f"{visibility} struct {name} {{\n" + "\n".join(fields) + "\n}"
        members = ", ".join(f.split(":")[0].split()[-1] for f in fields)
        read = [f"        check_object(n, [{keys}])?", *reads, f"        {name} {{ {members} }}"]
        write = ["        w.begin_object()", *writes, "        w.end_object()"]
        self.codec(name, "\n".join(read), "\n".join(write))
        if name == "AppPlan":
            self.plan_topology([field for field in fields if not field.startswith("    pub events:")])

    def union(self, name: str, members: list[Schema]) -> None:
        if name == "ServicePlan":
            omitted = {"connection", "nonSqlCreds", "sqlite"}
            seen: set[str] = set()
            for branch in members:
                props = schema(branch["properties"])
                live = [k for k in omitted if "not" not in schema(props[k])]
                if len(live) != 1 or live[0] in seen:
                    raise GenerationError("ServicePlan has an ambiguous database branch")
                [field] = live
                required = entries(branch["required"])
                if (field in required) != (field != "connection"):
                    raise GenerationError(f"ServicePlan changes requiredness of {field}")
                seen.add(field)
                self.project(schema(props[field]), camel(field))
                common = {**branch, "properties": {k: v for k, v in props.items() if k not in omitted},
                          "required": [k for k in required if k not in omitted]}
                self.record_common_service(common)
            if seen != omitted:
                raise GenerationError("ServicePlan database branch is missing")
            return
        tag = TAGS.get(name, "")
        parts = [self.union_member(name, member, tag) for member in members]
        labels = {label for label, _, _ in parts}
        if len(labels) != len(parts):
            raise GenerationError(f"{name} has ambiguous union branches")
        overrides = VARIANTS.get(name)
        if overrides and labels != set(overrides.values()):
            raise GenerationError(f"{name} is missing a known branch")
        wire_name = "EffectiveToolingWire" if name == "EffectiveTooling" else name
        visibility = "priv" if wire_name != name else "pub"
        self.models[name] = f"{visibility} enum {wire_name} {{\n" + "\n".join(
            f"    {label} {{ value: {typ} }}," for label, typ, _ in parts
        ) + "\n}"
        self.codec(wire_name, union_reader(name, parts, tag), "\n".join([
            "        match x {",
            *(f"            .{label}(value) => Wire.write(value, mut w)," for label, _, _ in parts),
            "        }",
        ]))

    def record_common_service(self, shape: Schema) -> None:
        self.bind_name("ServicePlanFields", shape)
        if "ServicePlan" not in self.models:
            self.record("ServicePlan", shape)

    def union_member(self, name: str, member: Schema, tag: str) -> tuple[str, str, Schema]:
        body, ref = self.resolve(member)
        kind = text(body["type"])
        props = schema(body.get("properties", {}))
        tags = entries(schema(props.get(tag, {})).get("enum", []))
        overrides = VARIANTS.get(name)
        if overrides:
            required = sorted(text(k) for k in entries(body.get("required", [])))
            if tags:
                key = ",".join(sorted(text(tag) for tag in tags))
                if (name == "Artifact" and "specInline" in required) or (name == "EndpointPlan" and "socketPath" in required):
                    key += ":specInline" if name == "Artifact" else ":socketPath"
            else:
                key = ("" if ref else ",".join(required)) if kind == "object" else kind
            if key not in overrides:
                raise GenerationError(f"{name} has an unrecognized branch: {key!r}")
            label = overrides[key]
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
                     if isinstance(key, str) and key not in {"version", "valueModel", "runtime"}
                     and len(values := entries(schema(props[key]).get("enum", []))) == 1}
            self.record(typ, body, fixed)
        return label, typ, body

    def plan_topology(self, fields: list[str]) -> None:
        names = [field.split(":")[0].split()[-1] for field in fields]
        self.models["AppPlanBase"] = "pub struct AppPlanBase {\n" + "\n".join(fields) + "\n}"
        borrowed = ",\n        ".join(
            f"{name}: x.{name}" + ("" if name == "value_model" else ".clone()") for name in names
        )
        moved = ",\n        ".join(
            f"{name}: " + ("recorded_extensions(x.extensions)" if name == "extensions" else f"x.{name}") for name in names
        )
        self.codecs["AppPlanBase"] = "\n\n".join([
            *(f"pub fn {name}.topology(x: {name}) -> AppPlanBase {{\n"
              f"    AppPlanBase {{\n        {borrowed},\n    }}\n}}"
              for name in ("AppPlan", "AppliedAppPlan")),
            "pub fn applied_record(move x: AppPlan, engine_identity: Option<EngineIdentity>) -> AppliedAppPlan {\n"
            f"    AppliedAppPlan {{\n        {moved},\n        engine_identity: engine_identity.clone(),\n    }}\n}}",
        ])


def main() -> None:
    check = sys.argv[1:] == ["--check"]
    if sys.argv[1:] and not check:
        raise GenerationError("Only --check is supported")
    root = schema(json.load(sys.stdin))
    out = Path(__file__).resolve().parent
    with (out / "reviewed-filters.json").open(encoding="utf-8") as source:
        reviewed = schema(json.load(source))
    filters = {text(value) for value in entries(root["x-native-filters"])}
    if filters != reviewed.keys():
        raise GenerationError(
            f"SDK filter review required; added: {sorted(filters - reviewed.keys())}; removed: {sorted(reviewed.keys() - filters)}"
        )
    gen = Generator(schema(root["$defs"]))
    for name, value in schema(root["properties"]).items():
        gen.project(schema(value), name)
    for dest, definitions in (("types.blood", gen.models), ("wire.blood", gen.codecs)):
        source = (
            "// Generated by generate.py from the ordered SDK JSON Schema.\n"
            "// allow: SIZE_OK - generated wire declarations.\n"
            "namespace plan\n\n" + "\n\n".join(definitions.values()) + "\n"
        )
        path = out / dest
        if check:
            if path.read_text(encoding="utf-8") != source:
                raise GenerationError(f"{path.name} is stale; run bun native/plan/check-generated.ts --write")
        else:
            path.write_text(source, encoding="utf-8")


if __name__ == "__main__":
    main()
