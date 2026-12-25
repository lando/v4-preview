import type { EventTrigger, InputDefinition } from "./index.ts";

export type InputValue = string | number | boolean;
export type InputProblem = "unknown" | "required" | "type" | "choice";
export type InputCoercion =
  | { readonly status: "coerced"; readonly inputs: Readonly<Record<string, InputValue>> }
  | { readonly status: "invalid"; readonly input: string; readonly problem: InputProblem };
type Coerced =
  | { readonly ok: true; readonly value: InputValue }
  | { readonly ok: false; readonly problem: InputProblem };

const ok = (value: InputValue): Coerced => ({ ok: true, value });
const coerce = (definition: InputDefinition, value: InputValue): Coerced => {
  switch (definition.type) {
    case "boolean":
      return value === true || value === "true"
        ? ok(true)
        : value === false || value === "false"
          ? ok(false)
          : { ok: false, problem: "type" };
    case "number": {
      const number =
        typeof value === "number"
          ? value
          : /^-?\d+(?:\.\d+)?$/u.test(String(value))
            ? Number(value)
            : Number.NaN;
      return Number.isFinite(number) ? ok(number) : { ok: false, problem: "type" };
    }
    case "choice":
      return typeof value === "string" && (definition.options ?? []).includes(value)
        ? ok(value)
        : { ok: false, problem: "choice" };
    case "string":
    case "environment":
      return ok(String(value));
    default: {
      const exhaustive: never = definition.type;
      return exhaustive;
    }
  }
};
const unset = (definition: InputDefinition): InputValue =>
  definition.type === "boolean" ? false : definition.type === "number" ? 0 : "";

/** Coerce supplied values to each declared input's type; problems name the input, never the value. */
export const coerceInputs = (
  trigger: EventTrigger,
  supplied: ReadonlyMap<string, InputValue>,
): InputCoercion => {
  const definitions = trigger.inputs ?? {};
  for (const name of supplied.keys())
    if (!Object.hasOwn(definitions, name)) return { status: "invalid", input: name, problem: "unknown" };
  const inputs: Record<string, InputValue> = Object.create(null);
  for (const [name, definition] of Object.entries(definitions)) {
    const value = supplied.get(name) ?? definition.default;
    if (value === undefined && definition.required)
      return { status: "invalid", input: name, problem: "required" };
    const coerced = value === undefined ? ok(unset(definition)) : coerce(definition, value);
    if (!coerced.ok) return { status: "invalid", input: name, problem: coerced.problem };
    inputs[name] = coerced.value;
  }
  return { status: "coerced", inputs };
};
