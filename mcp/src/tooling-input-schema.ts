import type { NormalizedToolingArg, NormalizedToolingFlag, ToolingInputDeclaration } from "@lando/sdk/schema";
import type { JsonSchemaObject } from "./registry";

/** The per-call app selector every command and tooling tool accepts (a fresh object per schema). */
export const appPathInputSchema = (): JsonSchemaObject => ({
  type: "string",
  description:
    "App directory (absolute or relative to session cwd). Uses its allowed plugin tools. See lando://apps (apps[].appRoot).",
});

const approval: JsonSchemaObject = {
  type: "boolean",
  description: "Approve this destructive run. Without it, Lando asks the client's user, or refuses.",
};

const group = (
  members: readonly (NormalizedToolingFlag | NormalizedToolingArg)[],
  extra: JsonSchemaObject = {},
): JsonSchemaObject => {
  const required = members.filter((member) => member.required).map((member) => member.name);
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      ...Object.fromEntries(
        members.map((member) => [
          member.name,
          {
            type: "boolean" in member && member.boolean ? "boolean" : "string",
            ...(member.description === undefined ? {} : { description: member.description }),
            ...(member.choices === undefined ? {} : { enum: [...member.choices] }),
            ...(member.default === undefined ? {} : { default: member.default }),
            ...(member.sensitive ? { writeOnly: true } : {}),
          },
        ]),
      ),
      ...extra,
    },
    ...(required.length === 0 ? {} : { required }),
  };
};

/** A destructive tool also takes `flags.yes`, which approves the call and is not one of the task's inputs. */
export const toolingInputSchema = (input: ToolingInputDeclaration, destructive = false): JsonSchemaObject => {
  const raw = input.flags.length + input.args.length === 0 && input.acceptsArguments;
  const required = (["flags", "args"] as const).filter((key) => input[key].some((member) => member.required));
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      flags: group(input.flags, destructive ? { yes: approval } : {}),
      args: raw
        ? {
            type: "object",
            properties: { args: { type: "array", items: { type: "string" } } },
            additionalProperties: false,
          }
        : group(input.args),
      appPath: appPathInputSchema(),
    },
    ...(required.length === 0 ? {} : { required }),
    "x-lando-input-revision": input.revision,
    "x-lando-accepts-arguments": input.acceptsArguments,
  };
};
