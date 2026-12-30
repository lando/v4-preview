"""JSON Schema nodes used by the AppPlan generator."""

import json

from wire_names import camel

type Json = dict[str, Json] | list[Json] | str | int | float | bool | None
type Schema = dict[str, Json]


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


def limits(shape: Schema) -> str:
    """Project portable JSON Schema bounds without depending on a regex engine."""
    merged = shape.copy()
    for layer in entries(shape.get("allOf", [])):
        merged.update(schema(layer))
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
