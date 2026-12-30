"""JSON Schema nodes used by the AppPlan generator."""

import json
import re
from typing import Final

from wire_names import camel

type Json = dict[str, Json] | list[Json] | str | int | float | bool | None
type Schema = dict[str, Json]

ANNOTATIONS: Final = {"$schema", "description", "title", "examples", "x-lando-merge", "deprecated", "x-deprecation"}
KEYWORDS: Final = {
    "$ref", "additionalProperties", "allOf", "anyOf", "const", "default", "enum", "exclusiveMinimum",
    "format", "items", "maximum", "maxItems", "maxLength", "minimum", "minItems", "minLength",
    "not", "pattern", "prefixItems", "properties", "propertyNames", "required", "type",
}


class GenerationError(Exception):
    """The reference emits a shape with no declared Blood projection."""


def schema(value: Json) -> Schema:
    assert isinstance(value, dict)
    return value


def entries(value: Json) -> list[Json]:
    assert isinstance(value, list)
    return value


def text(value: Json) -> str:
    assert isinstance(value, str)
    return value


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


def intersect(left: Schema, right: Schema) -> Schema:
    result = left.copy()
    for key, value in right.items():
        if key not in result:
            result[key] = value
        elif result[key] != value:
            match key:
                case "minimum" | "exclusiveMinimum" | "minLength" | "minItems":
                    result[key] = max(number(value), number(result[key]))
                case "maximum" | "maxLength" | "maxItems":
                    result[key] = min(number(value), number(result[key]))
                case "items":
                    result[key] = intersect(schema(result[key]), schema(value))
                case "prefixItems":
                    result[key] = [intersect(schema(a), schema(b))
                                   for a, b in zip(entries(result[key]), entries(value), strict=True)]
                case _:
                    raise GenerationError(f"Unsupported intersection for {key}: {result[key]!r} and {value!r}")
    return result


def number(value: Json) -> int | float:
    assert isinstance(value, int | float) and not isinstance(value, bool)
    return value


class WireSchema:
    """Normalize intersections and prove aliases before granting a stable Blood name."""

    def __init__(self, definitions: Schema) -> None:
        self.definitions = definitions
        self.aliases: dict[str, str] = {}

    def definition(self, name: str) -> tuple[Schema, str]:
        if name not in self.aliases:
            base = re.sub(r"_\d+$", "", name)
            if base != name and self.signature(schema(self.definitions[base])) != self.signature(schema(self.definitions[name])):
                raise GenerationError(f"{name} and {base} are not equivalent wire shapes")
            self.aliases[name] = base
        return self.normalize(schema(self.definitions[name]), dereference=False), self.aliases[name]

    def normalize(self, shape: Schema, *, dereference: bool = False) -> Schema:
        unknown = shape.keys() - KEYWORDS - ANNOTATIONS
        if unknown:
            raise GenerationError(f"Unsupported schema keywords: {sorted(unknown)}")
        result: Schema = {}
        for key, value in shape.items():
            if key in ANNOTATIONS or key == "allOf":
                continue
            match key:
                case "$ref":
                    name = text(value).removeprefix("#/$defs/")
                    if name not in self.definitions:
                        raise GenerationError(f"Unknown schema reference: {value}")
                    if dereference or len(shape.keys() - ANNOTATIONS) > 1:
                        result = intersect(result, self.normalize(schema(self.definitions[name]), dereference=dereference))
                    else:
                        result[key] = value
                case "properties":
                    result[key] = {k: self.normalize(schema(v), dereference=dereference)
                                   for k, v in schema(value).items()}
                case "anyOf" | "prefixItems":
                    result[key] = [self.normalize(schema(v), dereference=dereference) for v in entries(value)]
                case "items" | "not" | "propertyNames" | "additionalProperties" if isinstance(value, dict):
                    result[key] = self.normalize(value, dereference=dereference)
                case _:
                    result[key] = value
        layers = [self.normalize(schema(part), dereference=dereference) for part in entries(shape.get("allOf", []))]
        layers = [part for part in layers if part]
        for branch in layers:
            # A reference wrapped by allOf is a constraint, not an annotation.
            if "$ref" in branch and (result or len(layers) > 1):
                branch = self.normalize(branch, dereference=True)
            result = intersect(result, branch)
        return result

    def signature(self, shape: Schema) -> str:
        return json.dumps(self.normalize(shape, dereference=True), sort_keys=True)


def limits(shape: Schema) -> str:
    """Project portable JSON Schema bounds without depending on a regex engine."""
    merged = shape
    values: dict[str, str] = {}
    for source, target in (("minimum", "min"), ("maximum", "max"), ("exclusiveMinimum", "above")):
        num = merged.get(source)
        if isinstance(num, int | float):
            values[target] = str(float(num))
    for source, target in (("minLength", "min_size"), ("maxLength", "max_size"),
                           ("minItems", "min_size"), ("maxItems", "max_size")):
        if source in merged:
            values[target] = str(merged[source])
    if "propertyNames" in merged:
        condition = schema(schema(merged["propertyNames"]).get("not", {}))
        if "const" in condition:
            values["forbidden_key"] = literal(condition["const"])
    return ", ".join(f"{key}: .Some({value})" for key, value in values.items())
