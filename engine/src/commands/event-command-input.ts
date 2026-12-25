import { CommandInputValidationError } from "@lando/sdk/errors";
import { suggestionForUnknownKey } from "@lando/sdk/schema";

/**
 * What a canonical command accepts from an event step, and the check of a step's input against it.
 * The run that refuses the input and the lint finding that reports it first both use this one check.
 */

/** The part of a flag or argument declaration the check reads. Specs and their JSON copies both fit. */
export interface EventCommandInputDefinition {
  readonly type?: string;
  readonly valueType?: "string" | "integer";
  readonly multiple?: boolean;
  readonly required?: boolean;
  readonly default?: unknown;
  readonly options?: ReadonlyArray<string>;
  readonly sensitive?: boolean;
  /** A parse function, or `true` in a JSON copy. Only the run knows what it accepts. */
  readonly parse?: unknown;
}

export interface EventCommandInputSpec {
  readonly id: string;
  readonly flags?: Readonly<Record<string, EventCommandInputDefinition>>;
  readonly args?: Readonly<Record<string, EventCommandInputDefinition>>;
  readonly strict?: boolean;
}

type InputKind = "flag" | "arg";

interface InputField {
  readonly target: string;
  readonly kind: InputKind;
  readonly field: string;
}

export const commandInputOptionError = (
  input: InputField,
  value: unknown,
  options: readonly string[] | undefined,
): CommandInputValidationError | undefined => {
  if (options === undefined || (typeof value === "string" && options.includes(value))) return undefined;
  const suggestion = typeof value === "string" ? suggestionForUnknownKey(value, options) : undefined;
  return new CommandInputValidationError({
    ...input,
    reason: "option",
    message: `${input.target} does not accept that ${input.field}.`,
    remediation: `${suggestion === undefined ? "" : `${suggestion} `}${input.field} takes one of: ${options.join(", ")}.`,
  });
};

const typeError = (input: InputField, expected: string): CommandInputValidationError =>
  new CommandInputValidationError({
    ...input,
    reason: "type",
    message: `${input.kind === "arg" ? "argument" : "flag"} ${input.field} for ${input.target} must be ${expected}.`,
    remediation: `Pass ${expected} for ${input.field}.`,
  });

/** The kind of value a definition takes that `value` is not, or undefined when it fits. */
const expectedType = (value: unknown, { type, valueType }: EventCommandInputDefinition) => {
  if (type === "boolean") return typeof value === "boolean" ? undefined : "true or false";
  if (valueType === "integer") return Number.isInteger(value) ? undefined : "an integer";
  if (type === "number") return Number.isFinite(value) ? undefined : "a number";
  return typeof value === "string" ? undefined : "a string";
};

const occurrenceError = (
  input: InputField,
  value: unknown,
  definition: EventCommandInputDefinition,
): CommandInputValidationError | undefined => {
  const expected = expectedType(value, definition);
  if (expected !== undefined) return typeError(input, expected);
  // The options of a flag that parses its value describe the parsed value.
  return definition.parse === undefined
    ? commandInputOptionError(input, value, definition.options)
    : undefined;
};

const valueError = (
  input: InputField,
  value: unknown,
  definition: EventCommandInputDefinition,
): CommandInputValidationError | undefined => {
  if (definition.multiple !== true)
    return Array.isArray(value)
      ? typeError(input, "a single value")
      : occurrenceError(input, value, definition);
  if (!Array.isArray(value)) return typeError(input, "an array");
  for (const occurrence of value) {
    const error = occurrenceError(input, occurrence, definition);
    if (error !== undefined) return error;
  }
  return undefined;
};

const unknownError = (input: InputField, names: ReadonlyArray<string>): CommandInputValidationError => {
  const label = input.kind === "arg" ? "argument" : "flag";
  return new CommandInputValidationError({
    ...input,
    reason: "unknown",
    message: `Unknown ${label} ${input.field} for ${input.target}.`,
    remediation:
      suggestionForUnknownKey(input.field, names) ??
      (names.length === 0
        ? `Remove ${input.field}. ${input.target} takes no ${label}s.`
        : `Remove ${input.field}, or use one of: ${names.join(", ")}.`),
  });
};

const recordErrors = (
  target: string,
  kind: InputKind,
  values: Readonly<Record<string, unknown>>,
  definitions: Readonly<Record<string, EventCommandInputDefinition>>,
  unread: (kind: InputKind, field: string) => boolean,
): ReadonlyArray<CommandInputValidationError> => [
  ...Object.keys(values)
    .filter((field) => !Object.hasOwn(definitions, field))
    .map((field) => unknownError({ target, kind, field }, Object.keys(definitions))),
  ...Object.entries(definitions).flatMap(([field, definition]) => {
    const input = { target, kind, field };
    const supplied = Object.hasOwn(values, field);
    if (supplied && unread(kind, field)) return [];
    const value = supplied ? values[field] : definition.default;
    if (supplied || value !== undefined) {
      const error = valueError(input, value, definition);
      return error === undefined ? [] : [error];
    }
    return definition.required === true
      ? [
          new CommandInputValidationError({
            ...input,
            reason: "required",
            message: `Missing required ${kind === "arg" ? "argument" : "flag"} ${field} for ${target}.`,
            remediation: `Provide ${field}.`,
          }),
        ]
      : [];
  }),
];

/**
 * Everything wrong with a step's input that its values alone show, in the order the run reports it.
 * A part left undefined, and a value `unread` names, is not judged: it is known only when the step runs.
 */
export const eventCommandInputErrors = (
  spec: EventCommandInputSpec,
  input: {
    readonly flags: Readonly<Record<string, unknown>> | undefined;
    readonly args: Readonly<Record<string, unknown>> | undefined;
    readonly raw: ReadonlyArray<string> | undefined;
  },
  unread: (kind: InputKind, field: string) => boolean = () => false,
): ReadonlyArray<CommandInputValidationError> => [
  ...(input.flags === undefined ? [] : recordErrors(spec.id, "flag", input.flags, spec.flags ?? {}, unread)),
  ...(input.args === undefined ? [] : recordErrors(spec.id, "arg", input.args, spec.args ?? {}, unread)),
  ...(spec.strict !== false && input.raw !== undefined && input.raw.length > 0
    ? [
        new CommandInputValidationError({
          target: spec.id,
          kind: "arg",
          field: "raw",
          reason: "strict",
          message: `${spec.id} does not accept raw arguments.`,
          remediation: "Remove raw arguments.",
        }),
      ]
    : []),
];
