"""Dispatch typed alternatives by their wire shape."""

from wire_names import KINDS
from wire_schema import GenerationError, Schema, entries, literal, schema, text, variant

type UnionPart = tuple[str, str, Schema]


def literal_union(name: str, shape: Schema) -> tuple[str, str, str]:
    values = entries(shape["enum"])
    model = f"@derive(Copy, Eq, Show)\npub enum {name} {{ {', '.join(map(variant, values))} }}"
    match shape["type"]:
        case "number":
            typ = "i64"
        case "boolean":
            typ = "bool"
        case "string":
            typ = "str"
        case _:
            raise GenerationError(f"{name}: unsupported literal type")
    read = "\n".join(f"            {literal(v)} => .{variant(v)}," for v in values)
    write = "\n".join(f"            .{variant(v)} => w.{typ}({literal(v)})," for v in values)
    fallback = "" if typ == "bool" and len(values) == 2 else (
        f"\n            _ => fail error(.InvalidValue, {literal(' | '.join(map(str, values)))}),"
    )
    return model, f"        match Wire.read<{typ}>(n)? {{\n{read}{fallback}\n        }}", f"        match x {{\n{write}\n        }}"


def tagged_reader(name: str, objects: list[UnionPart], tag: str) -> list[str]:
    k = literal(tag)
    read = []
    if name == "ServiceDataTree":
        read.append('        if n.get("owner").is_none() { return .RecordedPlannedUser(Wire.read<ServiceDataTreeRecordedPlannedUser>(n)?) }')
    read.append(f"        let tag = read_key<str>(n, {k})?")
    seen: set[str] = set()
    for label, typ, body in objects:
        values = entries(schema(schema(body["properties"])[tag]).get("enum", []))
        if not values:
            if (name, label) != ("ServiceDataTree", "RecordedPlannedUser"):
                raise GenerationError(f"{name}.{label} has no discriminator value")
            continue
        for value in values:
            discriminator = text(value)
            if discriminator in seen and (name, discriminator) not in {("Artifact", "build"), ("EndpointPlan", "internal")}:
                raise GenerationError(f"{name} repeats discriminator {discriminator}")
            seen.add(discriminator)
        condition = " || ".join(f"tag == {literal(v)}" for v in values)
        suffix = {
            ("Artifact", "Build"): 'n.get("specInline").is_none()',
            ("Artifact", "InlineBuild"): 'n.get("specInline").is_some()',
            ("EndpointPlan", "Internal"): 'optional_key<str>(n, "protocol")? != .Some("unix")',
            ("EndpointPlan", "Unix"): 'optional_key<str>(n, "protocol")? == .Some("unix")',
        }.get((name, label))
        if suffix:
            condition = f"({condition}) && {suffix}"
        read.append(f"        if {condition} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
    read.append(f'        fail at_key(error(.UnknownDiscriminator, "known {name} discriminator"), {k})')
    return read


def untagged_objects(name: str, objects: list[UnionPart]) -> list[str]:
    if name == "EffectiveTooling":
        return [
            '        if n.get("version").is_some() { return .Current(Wire.read<EffectiveToolingCurrent>(n)?) }',
            '        .Recorded(Wire.read<EffectiveToolingRecorded>(n)?)',
        ]
    if name == "ServiceDataVersionRecord":
        types = {label: typ for label, typ, _ in objects}
        return [
            f'        if n.get("format").is_some() {{ return .InnodbDictionaryHeader(Wire.read<{types["InnodbDictionaryHeader"]}>(n)?) }}',
            f'        .Pattern(Wire.read<{types["Pattern"]}>(n)?)',
        ]
    if name not in {"CompiledEventStep", "EventForSelector"}:
        raise GenerationError(f"{name} has an ambiguous untagged object union")
    read = []
    for label, typ, body in sorted(objects, key=lambda p: -len(entries(p[2].get("required", [])))):
        props = schema(body["properties"])
        conditions = [f"n.get({literal(k)}).is_some()" for k in entries(body["required"])]
        if name == "CompiledEventStep" and "defer" in entries(body["required"]):
            mode = schema(props["defer"])["type"]
            conditions.append(f'field_is(n, "defer", .{KINDS[text(mode)]})')
        read.append(f"        if {' && '.join(conditions)} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
    read.append(f'        fail error(.InvalidValue, "valid {name} shape")')
    return read


def union_reader(name: str, parts: list[UnionPart], tag: str) -> str:
    read = ["        check_environment_budget(n)?"] if name == "EnvironmentValue" else []
    objects: list[UnionPart] = []
    arrays = [p for p in parts if p[2]["type"] == "array"]
    for label, typ, body in parts:
        kind = text(body["type"])
        if kind == "object":
            objects.append((label, typ, body))
        elif kind != "array" or len(arrays) == 1:
            read.append(f"        if n.kind() is .{KINDS[kind]} {{ return .{label}(Wire.read<{typ}>(n)?) }}")
    if len(arrays) > 1:
        # Empty arrays satisfy all three homogeneous event-argument arms. Use the string arm.
        if {label for label, _, _ in arrays} != {"StringList", "NumberList", "BooleanList"}:
            raise GenerationError(f"{name} has an ambiguous array union")
        for label, typ, body in arrays:
            kind = KINDS[text(schema(body["items"])["type"])]
            empty = "n.len() == 0 || " if kind == "Str" else ""
            read.append(f"        if n.is_array() && ({empty}element_is(n, .{kind})) {{ return .{label}(Wire.read<{typ}>(n)?) }}")
    if objects:
        read.append('        if !n.is_object() { fail error(.WrongType, "object") }')
    if tag:
        read.extend(tagged_reader(name, objects, tag))
    elif len(objects) == 1:
        label, typ, _ = objects[0]
        read.append(f"        .{label}(Wire.read<{typ}>(n)?)")
    elif objects:
        read.extend(untagged_objects(name, objects))
    else:
        read.append(f'        fail error(.WrongType, "{name}")')
    return "\n".join(read)
