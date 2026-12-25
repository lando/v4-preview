import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { orDieWithRole } from "@lando/sdk/command-result";
import { Effect, Predicate } from "effect";
import { readBounded } from "./bounded-read.ts";
import type { InputValue } from "./events/inputs.ts";
import { expressionDataFromUnknownSync } from "./language/expressions.ts";
import { type PlanErrorReason, planError } from "./plan-errors.ts";

// The --event-path payload and other JSON-valued flags, admitted once at the boundary.
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
const fail = (reason: PlanErrorReason) => Effect.fail(planError(reason));
const field = (value: JsonValue | undefined, ...path: readonly string[]): JsonValue | undefined =>
  path.reduce<JsonValue | undefined>(
    (current, key) => (Predicate.isObject(current) ? current[key] : undefined),
    value,
  );

// Text that is not bounded JSON stays text: `--matrix os=ubuntu-latest` filters on a string.
export const parseJson = (
  text: string,
  limits?: { readonly valueBytes: number; readonly valueNodes: number },
): JsonValue => {
  try {
    const value: unknown = JSON.parse(text);
    expressionDataFromUnknownSync(value, limits === undefined ? {} : { limits });
    return isJsonValue(value) ? value : text;
  } catch (error) {
    if (error instanceof Error) return text;
    throw error;
  }
};
const isJsonValue = (value: unknown): value is JsonValue =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (Array.isArray(value) && value.every(isJsonValue)) ||
  (typeof value === "object" && Object.values(value).every(isJsonValue));

export const readPayload = Effect.fn("GithubActions.readEventPayload")(function* (path: string) {
  const unreadable = () => planError("event-payload-unreadable");
  const read = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => open(path, constants.O_RDONLY | constants.O_NONBLOCK),
          catch: unreadable,
        }),
        (file) =>
          Effect.tryPromise({ try: () => file.close(), catch: unreadable }).pipe(orDieWithRole("cleanup")),
      );
      const info = yield* Effect.tryPromise({ try: () => handle.stat(), catch: unreadable });
      if (!info.isFile()) return yield* unreadable();
      return yield* readBounded(
        {
          size: info.size,
          read: (buffer) => handle.read(buffer, 0, buffer.length, null).then((r) => r.bytesRead),
        },
        Number.MAX_SAFE_INTEGER,
      );
    }),
  );
  switch (read.status) {
    case "read":
      break;
    case "invalid-encoding":
      return yield* fail("event-payload-invalid");
    case "file-limit":
    case "aggregate-limit":
    case "unreadable-file":
      return yield* fail("event-payload-unreadable");
    default: {
      const exhaustive: never = read;
      return exhaustive;
    }
  }
  const parsed = parseJson(read.content);
  if (!Predicate.isObject(parsed)) return yield* fail("event-payload-invalid");
  return parsed;
});

export const payloadText = (payload: JsonValue | undefined, ...path: readonly string[]) => {
  const value = field(payload, ...path);
  return value === undefined || typeof value === "string"
    ? Effect.succeed(value)
    : fail("event-payload-invalid");
};
export const payloadInputs = (payload: JsonValue | undefined) => {
  const value = field(payload, "inputs");
  if (value === undefined) return Effect.succeed(new Map<string, InputValue>());
  if (!Predicate.isObject(value)) return fail("event-payload-invalid");
  const entries = Object.entries(value).flatMap(([key, item]): [string, InputValue][] =>
    typeof item === "string" || typeof item === "number" || typeof item === "boolean" ? [[key, item]] : [],
  );
  return entries.length === Object.keys(value).length
    ? Effect.succeed(new Map(entries))
    : fail("event-payload-invalid");
};
