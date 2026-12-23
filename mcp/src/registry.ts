/**
 * MCP command-registry projection.
 *
 * The MCP catalog is a projection of the canonical `LandoCommandSpec` registry:
 * one tool per allowlisted command id, with an input schema derived
 * from the command's declared `flags`/`args`. This module owns the pure
 * derivation and validation logic — no command graph, no Effect runtime — so a
 * consumer can build a catalog or validate a tool input without pulling the
 * compiled CLI into scope.
 */
import { McpToolInputError } from "@lando/sdk/errors";
import type { CommandCompletion, DestructivePolicy, ToolingInputDeclaration } from "@lando/sdk/schema";
import { appPathInputSchema, toolingInputSchema } from "./tooling-input-schema";

export { appPathInputSchema } from "./tooling-input-schema";

import type { Effect, Schema } from "effect";
import { Predicate } from "effect";
import type { McpProgressFrame, McpRunInput } from "./dispatch";

export interface McpCommandSpec {
  readonly id: string;
  readonly summary: string;
  readonly description?: string;
  readonly mcpAllowed?: boolean;
  /** The command's policy; drives the destructive annotation and confirmation. */
  readonly destructive?: DestructivePolicy;
  /** Runs on host services, never in an app's generation: its result never depends on app plugins. */
  readonly appIndependent?: true;
  readonly bindInput?: (input: McpRunInput) => Effect.Effect<McpRunInput, unknown>;
  readonly flags?: Readonly<Record<string, unknown>>;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly toolingInput?: ToolingInputDeclaration;
  readonly inputRedactionTokens?: (input: unknown) => readonly string[];
  readonly run: (input: McpRunInput) => Effect.Effect<unknown, unknown, unknown>;
  readonly resultSchema: Schema.Codec<unknown, unknown>;
  readonly streamFrames?: (result: unknown) => ReadonlyArray<McpProgressFrame>;
  readonly redactionTokens?: (result: unknown) => ReadonlyArray<string>;
  readonly completion?: {
    bivarianceHack(result: unknown, input: unknown): CommandCompletion;
  }["bivarianceHack"];
}

/** A single command projected as an MCP tool. */
export type McpPluginProvenance = "bundled" | "system" | "user" | "app" | "explicit";

export type McpCommandEntry = {
  readonly spec: McpCommandSpec;
  readonly plugin?: {
    readonly name: string;
    /** Authorization class: only reviewed bundled contributions inherit default allowance. */
    readonly source: "bundled" | "external";
    /** Discovery tier the selected contribution came from. */
    readonly provenance?: McpPluginProvenance;
  };
} & ({ readonly kind: "command" } | { readonly kind: "tooling" });

/**
 * The FlagSpec/ArgSpec view the derivation reads. `LandoCommandSpec.flags` /
 * `.args` are keyed by name; each value is interpreted as this shape.
 */
export interface McpInputMemberView {
  readonly type?: "string" | "boolean" | "number" | "option" | "record";
  readonly description?: string;
  readonly required?: boolean;
  readonly multiple?: boolean;
  readonly valueType?: "string" | "integer";
  readonly min?: number;
  readonly options?: ReadonlyArray<string>;
  readonly sensitive?: boolean;
  readonly stdio?: "stdin" | "stdout";
  readonly attachedValue?: { readonly remediation: string };
}

/** A JSON-Schema-shaped object (the value carried in `McpToolDescriptor.inputSchema`). */
export type JsonSchemaObject = Record<string, unknown>;

const asView = (value: unknown): McpInputMemberView =>
  Predicate.isObjectOrArray(value) ? (value as McpInputMemberView) : {};

const memberType = (view: McpInputMemberView): "string" | "boolean" | "number" | "integer" | "object" => {
  if (view.valueType === "integer") return "integer";
  if (view.type === "record") return "object";
  if (view.type === "option") return "string";
  return view.type ?? "string";
};

const optionEnum = (view: McpInputMemberView): JsonSchemaObject => {
  if (view.options === undefined || view.options.length === 0) return {};
  return { enum: [...view.options] };
};

const promptAnswerSchema = (): JsonSchemaObject => ({
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }] } },
  ],
});

const memberSchema = (view: McpInputMemberView): JsonSchemaObject => {
  let description = view.description;
  if (view.stdio !== undefined) {
    const sentence = "A filesystem path is required; - is CLI-only.";
    description = description ? `${description} ${sentence}` : sentence;
  }
  if (view.type === "record") {
    const base: JsonSchemaObject = {
      type: "object",
      additionalProperties: promptAnswerSchema(),
      ...(view.sensitive === true ? { writeOnly: true } : {}),
    };
    return description === undefined ? base : { ...base, description };
  }
  const scalar: JsonSchemaObject = {
    type: memberType(view),
    ...optionEnum(view),
    ...(memberType(view) === "integer" && view.min !== undefined ? { minimum: view.min } : {}),
    ...(view.attachedValue === undefined ? {} : { minLength: 1 }),
  };
  const base: JsonSchemaObject = {
    ...(view.multiple === true ? { type: "array", items: scalar } : scalar),
    ...(view.sensitive === true ? { writeOnly: true } : {}),
  };
  return description === undefined ? base : { ...base, description };
};

const groupSchema = (members: Readonly<Record<string, unknown>> | undefined) => {
  const properties: JsonSchemaObject = {};
  const required: string[] = [];
  for (const [name, raw] of Object.entries(members ?? {})) {
    const view = asView(raw);
    properties[name] = memberSchema(view);
    if (view.required === true) required.push(name);
  }
  const schema = { type: "object", properties, additionalProperties: false };
  return { ...schema, ...(required.length === 0 ? {} : { required }) };
};

/**
 * Derive the JSON-Schema-shaped input object for a command tool from its
 * declared `flags`/`args`, plus the shared `appPath` selector. Commands that
 * declare neither get a closed object with empty `flags`/`args` groups.
 */
export const deriveToolInputSchema = (spec: McpCommandSpec): JsonSchemaObject => {
  if (spec.toolingInput !== undefined)
    return toolingInputSchema(spec.toolingInput, spec.destructive !== undefined);
  const groups = { flags: groupSchema(spec.flags), args: groupSchema(spec.args) };
  const required = (["flags", "args"] as const).filter((group) => groups[group].required !== undefined);
  return {
    type: "object",
    properties: { ...groups, appPath: appPathInputSchema() },
    additionalProperties: false,
    ...(required.length === 0 ? {} : { required }),
  };
};

/** The `{ flags?, args? }` payload an MCP tool call carries. */
export interface McpToolInput {
  readonly flags?: Record<string, unknown>;
  readonly args?: Record<string, unknown>;
  /** App directory this call targets; resolved against the session directory. */
  readonly appPath?: string;
}

const scalarTypeMatches = (view: McpInputMemberView, value: unknown): boolean => {
  switch (memberType(view)) {
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return (
        typeof value === "number" && Number.isInteger(value) && (view.min === undefined || value >= view.min)
      );
    default:
      return typeof value === "string";
  }
};

const promptAnswerValueMatches = (value: unknown): boolean =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item)),
    ));

const typeMatches = (view: McpInputMemberView, value: unknown): boolean => {
  if (view.multiple === true)
    return Array.isArray(value) && value.every((item) => scalarTypeMatches(view, item));
  return scalarTypeMatches(view, value);
};

const declaredOptions = (view: McpInputMemberView): ReadonlyArray<string> | undefined =>
  view.options !== undefined && view.options.length > 0 ? view.options : undefined;

const optionMatches = (view: McpInputMemberView, value: unknown): boolean => {
  const options = declaredOptions(view);
  if (options === undefined) return true;
  return typeof value === "string" && options.includes(value);
};

const valuesMatchOptions = (view: McpInputMemberView, value: unknown): boolean => {
  if (view.multiple === true) {
    return Array.isArray(value) && value.every((item) => optionMatches(view, item));
  }
  return optionMatches(view, value);
};

const validateRecord = (toolId: string, group: "flags" | "args", name: string, value: unknown): void => {
  if (!Predicate.isObject(value)) {
    throw new McpToolInputError({
      message: `Invalid type for ${group}.${name} on tool ${toolId}; expected object.`,
      toolId,
      path: `${group}.${name}`,
      remediation: `Provide ${group}.${name} as an object whose values are strings, numbers, booleans, or arrays of those.`,
    });
  }
  for (const [key, item] of Object.entries(value)) {
    if (promptAnswerValueMatches(item)) continue;
    throw new McpToolInputError({
      message: `Invalid value for ${group}.${name}.${key} on tool ${toolId}; expected a string, number, boolean, or array of those.`,
      toolId,
      path: `${group}.${name}.${key}`,
      remediation: `Provide ${group}.${name}.${key} as a string, finite number, boolean, or array of those.`,
    });
  }
};

const validateGroup = (
  toolId: string,
  group: "flags" | "args",
  members: Readonly<Record<string, unknown>> | undefined,
  provided: Record<string, unknown> | undefined,
): void => {
  const declared = members ?? {};
  const values = provided ?? {};
  for (const [name, value] of Object.entries(values)) {
    if (!Object.hasOwn(declared, name)) {
      throw new McpToolInputError({
        message: `Unknown ${group === "flags" ? "flag" : "argument"} "${name}" for tool ${toolId}.`,
        toolId,
        path: `${group}.${name}`,
        remediation: `Remove "${group}.${name}"; it is not part of the tool's input schema.`,
      });
    }
    const view = asView(declared[name]);
    if (group === "args" && view.stdio !== undefined && value === "-") {
      throw new McpToolInputError({
        message: `Argument ${name} on tool ${toolId} cannot use -; process streams are CLI-only.`,
        toolId,
        path: `args.${name}`,
        remediation: `Provide args.${name} as a filesystem path, or use - with the CLI.`,
      });
    }
    if (view.type === "record") validateRecord(toolId, group, name, value);
    else if (!typeMatches(view, value)) {
      const expected = view.multiple === true ? "array" : memberType(view);
      throw new McpToolInputError({
        message: `Invalid type for ${group}.${name} on tool ${toolId}; expected ${expected}.`,
        toolId,
        path: `${group}.${name}`,
        remediation: `Provide ${group}.${name} as a ${expected} value.`,
      });
    }
    if (view.attachedValue !== undefined && (Array.isArray(value) ? value.includes("") : value === "")) {
      throw new McpToolInputError({
        message: `Empty value for ${group}.${name} on tool ${toolId}.`,
        toolId,
        path: `${group}.${name}`,
        remediation: `Provide a non-empty value for ${group}.${name}, or omit it.`,
      });
    }
    if (!valuesMatchOptions(view, value)) {
      const options = declaredOptions(view) ?? [];
      throw new McpToolInputError({
        message: `Invalid value for ${group}.${name} on tool ${toolId}; expected one of: ${options.join(", ")}.`,
        toolId,
        path: `${group}.${name}`,
        remediation: `Provide ${group}.${name} as one of: ${options.join(", ")}.`,
      });
    }
  }
  for (const [name, raw] of Object.entries(declared)) {
    const view = asView(raw);
    if (view.required === true && !Object.hasOwn(values, name)) {
      throw new McpToolInputError({
        message: `Missing required ${group === "flags" ? "flag" : "argument"} "${name}" for tool ${toolId}.`,
        toolId,
        path: `${group}.${name}`,
        remediation: `Provide "${group}.${name}" in the tool call input.`,
      });
    }
  }
};

const validateTopLevelInput = (spec: McpCommandSpec, input: McpToolInput | undefined): void => {
  const toolId = spec.id;
  for (const key of Object.keys(input ?? {})) {
    if (key === "flags" || key === "args" || key === "appPath") continue;
    if (spec.toolingInput !== undefined)
      throw new McpToolInputError({
        toolId,
        message: "Unknown tooling input property.",
        remediation: 'Tool input accepts only "flags", "args", and "appPath"; remove other properties.',
      });
    throw new McpToolInputError({
      message: `Unknown input property "${key}" for tool ${toolId}.`,
      toolId,
      path: key,
      remediation: `Remove "${key}"; tool input accepts only "flags", "args", and "appPath".`,
    });
  }
};

/**
 * Validate a tool-call input against a command's derived schema. Throws
 * {@link McpToolInputError} carrying the offending `flags.<name>` / `args.<name>`
 * path. Returns the normalized `{ flags, args }` payload on success.
 */
export const validateToolInput = (
  spec: McpCommandSpec,
  input: McpToolInput | undefined,
): { readonly flags: Record<string, unknown>; readonly args: Record<string, unknown> } => {
  validateTopLevelInput(spec, input);
  for (const group of ["flags", "args"] as const) {
    const value = input?.[group];
    if (value !== undefined && !Predicate.isObject(value))
      throw new McpToolInputError({
        toolId: spec.id,
        path: group,
        message: `Tool ${group} must be an object.`,
        remediation: `Supply named ${group} as an object.`,
      });
  }
  const flags = input?.flags ?? {};
  const args = input?.args ?? {};
  if (spec.toolingInput === undefined) {
    validateGroup(spec.id, "flags", spec.flags, flags);
    validateGroup(spec.id, "args", spec.args, args);
  }
  return { flags, args };
};
