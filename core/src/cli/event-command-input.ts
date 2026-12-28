import {
  type EventCommandInputDefinition,
  type EventCommandInputSpec,
  commandInputOptionError,
  eventCommandInputErrors,
} from "@lando/engine/commands/event-command-input";
import { CommandInputValidationError } from "@lando/sdk/errors";
import type { ExecutableCommandInput } from "@lando/sdk/plugins";
import { Effect } from "effect";

type InputKind = "flag" | "arg";

/** What the command's own parser says is wrong. A sensitive value may be repeated in it, so that stays out. */
const parserReason = (cause: unknown, definition: EventCommandInputDefinition): string | undefined => {
  if (definition.sensitive === true || !(cause instanceof Error)) return undefined;
  const reason = cause.message.trim();
  return reason === "" ? undefined : reason.replace(/\.?$/u, ".");
};

/** Runs a flag's own `parse`, then checks what it returned against the flag's options. */
const parseOccurrence = Effect.fnUntraced(function* (
  target: string,
  kind: InputKind,
  field: string,
  value: unknown,
  definition: EventCommandInputDefinition,
) {
  const { parse } = definition;
  if (typeof parse !== "function") return value;
  const parsed: unknown = yield* Effect.tryPromise({
    try: async () => parse.call(definition, String(value)),
    catch: (cause) => {
      const reason = parserReason(cause, definition);
      return new CommandInputValidationError({
        target,
        kind,
        field,
        reason: "parse",
        message: `${kind} ${field} for ${target} could not be parsed${reason === undefined ? "." : `: ${reason}`}`,
        remediation: `Pass a value accepted by ${field}.`,
        cause,
      });
    },
  });
  const error = commandInputOptionError({ target, kind, field }, parsed, definition.options);
  return error === undefined ? parsed : yield* Effect.fail(error);
});

/** Fills in defaults and parses values the shared check already accepted. */
const parseRecord = Effect.fnUntraced(function* (
  target: string,
  kind: InputKind,
  values: Readonly<Record<string, unknown>>,
  definitions: Readonly<Record<string, EventCommandInputDefinition>>,
): Effect.fn.Return<Readonly<Record<string, unknown>>, CommandInputValidationError> {
  const parsed: Record<string, unknown> = Object.create(null);
  for (const [field, definition] of Object.entries(definitions)) {
    const value = Object.hasOwn(values, field) ? values[field] : definition.default;
    if (value === undefined) continue;
    parsed[field] = yield* Array.isArray(value)
      ? Effect.forEach(value, (occurrence) => parseOccurrence(target, kind, field, occurrence, definition), {
          concurrency: 1,
        })
      : parseOccurrence(target, kind, field, value, definition);
  }
  return parsed;
});

export const validateEventCommandInput = Effect.fnUntraced(function* (
  spec: EventCommandInputSpec,
  input: {
    readonly flags: Readonly<Record<string, unknown>>;
    readonly args: Readonly<Record<string, unknown>>;
    readonly raw: ReadonlyArray<string>;
  },
): Effect.fn.Return<
  ExecutableCommandInput & { readonly interaction: "interactive" | "non-interactive" },
  CommandInputValidationError
> {
  const [invalid] = eventCommandInputErrors(spec, input);
  if (invalid !== undefined) return yield* Effect.fail(invalid);
  const flags = yield* parseRecord(spec.id, "flag", input.flags, spec.flags ?? {});
  const args = yield* parseRecord(spec.id, "arg", input.args, spec.args ?? {});
  const parsedArgv = [
    ...Object.values(args).flatMap((value) =>
      Array.isArray(value) ? value.map((occurrence) => String(occurrence)) : [String(value)],
    ),
    ...input.raw,
  ];
  return {
    argv: input.raw,
    parsedArgv,
    flags,
    args,
    interaction: flags.interactive === true ? "interactive" : "non-interactive",
  };
});
