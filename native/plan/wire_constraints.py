"""Static reader hooks for JSON Schema refinements and reviewed SDK filters."""

from typing import Final

from wire_schema import GenerationError, Schema, entries, limits, literal, schema, text

HOST_LABEL: Final = r"[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?"
CERT_DNS: Final = rf"^(?=.{{1,253}}$)(?:\*\.)?{HOST_LABEL}(?:\.{HOST_LABEL})*(?![\s\S])"
IPV6_CHARS: Final = r"^[A-Fa-f0-9:.]+(?![\s\S])"
PATTERNS: Final = {
    r"^\/": "Slash",
    r"^\/[^\0\\]*$": "ContainerPath",
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$": "VersionTriple",
    r"^[0-9a-f]{64}$": "Hex64",
    r"^[a-f0-9]{56}$": "Hex56",
    r"^[a-f0-9]{64}$": "Hex64",
    r"^[a-f0-9]{96}$": "Hex96",
    r"^[a-f0-9]{128}$": "Hex128",
    r"^(?!\.{1,2}$)[A-Za-z0-9_.-]+$": "SecretFileName",
    rf"^(?=.{{1,253}}$){HOST_LABEL}(?:\.{HOST_LABEL})*(?![\s\S])": "AliasHost",
    r"^(?=.{1,253}$)[A-Za-z0-9*](?:[A-Za-z0-9*-]{0,61}[A-Za-z0-9*])?(?:\.[A-Za-z0-9*](?:[A-Za-z0-9*-]{0,61}[A-Za-z0-9*])?)*(?![\s\S])": "RouteHost",
    r"^[A-Za-z0-9-]+$": "Header",
    r"^[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?$": "Principal",
    r"^\/[^\s?#]*(?![\s\S])": "PathPrefix",
    r"^[a-z0-9][a-z0-9._-]*$": "LowerName",
    r"^[A-Za-z0-9][A-Za-z0-9._-]*$": "Name",
    r"^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$": "NpmName",
    r"^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$": "BuildFile",
    r"^\/(?:[A-Za-z0-9_-][A-Za-z0-9._+-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._+-]*)*$": "BuildPath",
    r"^https:\/\/[^\s]+$": "Https",
    r"^[a-z][a-z0-9-]{0,31}$": "DependencyKind",
}
FORMATS: Final = {
    ("ip", None): "Ip",
    ("ipv4", None): "Ipv4",
    ("ipv6", IPV6_CHARS): "Ipv6",
    ("uri", r"^[Hh][Tt][Tt][Pp][Ss]?://"): "HttpUri",
}
SDK_FILTERS: Final = {
    ("SqliteTargetConfig", "path"): "SqlitePath",
    ("LogSourceFile", "id"): "LogId",
    ("LogSourceConsole", "id"): "LogId",
    ("InlineMountPlan", "content"): "InlineContent",
}
SUPPORTED_DEFAULTS: Final = {
    ("RoutePlan", "priority"): 2,
    ("DataStorePlan", "kind"): "data",
    ("LogSourceFile", "required"): False,
    ("LogSourceFile", "timestamps"): False,
    ("DeprecationNotice", "severity"): "warn",
}
LAUNCHER_KEYS: Final = {"pattern": r"^:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$", "not": {"const": ":host"}}


def text_rule(shape: Schema) -> str:
    if shape.get("type") == "string" and "anyOf" in shape:
        variants = entries(shape["anyOf"])
        if len(variants) == 3 and all(branch in variants for branch in (
            {"pattern": CERT_DNS}, {"format": "ipv4"}, {"format": "ipv6", "pattern": IPV6_CHARS}
        )):
            return "Certificate"
        raise GenerationError(f"Unsupported string intersection: {shape}")
    pattern = shape.get("pattern")
    if "format" in shape:
        key = (text(shape["format"]), text(pattern) if pattern is not None else None)
        if key not in FORMATS:
            raise GenerationError(f"Unsupported format and pattern: {key}")
        return FORMATS[key]
    if pattern is not None:
        key = text(pattern)
        if key not in PATTERNS:
            raise GenerationError(f"Unsupported pattern: {key}")
        return PATTERNS[key]
    return ""


def field_checks(owner: str, key: str, shape: Schema, reference: str) -> list[str]:
    k = literal(key)
    result: list[str] = []
    if "default" in shape and SUPPORTED_DEFAULTS.get((owner, key)) != shape["default"]:
        raise GenerationError(f"{owner}.{key} has an unreviewed default: {shape['default']!r}")
    if shape.get("propertyNames") == LAUNCHER_KEYS:
        extra = schema(shape["additionalProperties"])
        if extra != {"type": "array", "prefixItems": [{"type": "string", "minLength": 1}],
                     "minItems": 1, "items": {"type": "string"}}:
            raise GenerationError("Launcher argv wire shape changed")
        result.append(f"        check_launchers(n, {k})?")
    elif "propertyNames" in shape and shape["propertyNames"] != {"not": {"const": "__proto__"}}:
        raise GenerationError(f"Unsupported property names constraint: {shape['propertyNames']}")
    rule = text_rule(shape) or SDK_FILTERS.get((owner, key), "")
    if reference == "SecretReference":
        rule = "SecretReference"
    if rule:
        result.append(f"        check_field_text(n, {k}, .{rule})?")
    if (owner, key) == ("InlineMountPlan", "mode"):
        result.append("        check_inline_mode(mode)?")
    if (owner, key) == ("SecretFileValueBoundText", "parts"):
        result.append("        check_secret_parts(parts)?")
    if (owner, key) == ("EffectiveToolingCurrent", "provenance"):
        result.append("        check_tooling_provenance(tasks.keys_view(), provenance)?")
    if "prefixItems" in shape:
        head = entries(shape["prefixItems"])
        if head == [{"type": "string", "minLength": 1}] and shape.get("items") == {"type": "string"}:
            result.append(f"        check_first_limits(n, {k}, Limits {{ min_size: .Some(1) }})?")
        elif head != [{"type": "string"}] and head != [shape.get("items")]:
            raise GenerationError(f"Unsupported tuple prefix at {owner}.{key}")
    return result


def item_checks(key: str, item: Schema) -> list[str]:
    result: list[str] = []
    k = literal(key)
    bound = limits(item)
    if bound:
        result.append(f"        check_item_limits(n, {k}, Limits {{ {bound} }})?")
    rule = text_rule(item)
    if rule:
        result.append(f"        check_items_text(n, {k}, .{rule})?")
    return result
