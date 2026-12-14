import { type OutputRedactionScope, redactLineText } from "@lando/redaction/line-stream";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { RedactionService, createPayloadValues, createStandaloneRedactor } from "@lando/redaction/service";
import type { AppPlanBase } from "@lando/sdk/schema";
import { Effect, Option } from "effect";

/**
 * Redaction for run-output tails read from a sidecar: the runtime's canonical
 * `secrets` patterns, plus the runtime's registered values and the applied
 * plan's sensitive values as exact matches.
 */
export const makeTailRedaction = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const service = yield* Effect.serviceOption(RedactionService);
  const redactor = Option.isSome(service)
    ? yield* service.value.forProfile("secrets")
    : createStandaloneRedactor("secrets");
  const registered = Option.isSome(service) ? (yield* service.value.payloadValues())() : undefined;
  const planned = planRedactionValues(plan);
  const payloadValues = createPayloadValues({
    substring: [...(registered?.substring ?? []), ...planned.substring],
    wholeToken: [...(registered?.wholeToken ?? []), ...planned.wholeToken],
  });
  return { redactor, payloadValues } satisfies OutputRedactionScope;
});

/**
 * One stream's tail, safe to show. A tail that does not start at the stream's
 * beginning starts mid-line, and a secret assignment cut before its name no
 * longer looks like one, so that partial first line is dropped (the whole tail
 * when it has no line break). The rest is redacted as one text before any
 * display cut, so a multi-line value cannot leak through a cut.
 */
export const redactTail = (scope: OutputRedactionScope, tail: string, truncated: boolean): string => {
  const newline = tail.indexOf("\n");
  const whole = truncated ? (newline === -1 ? "" : tail.slice(newline + 1)) : tail;
  return whole.length === 0 ? "" : redactLineText(scope, whole);
};

const DISPLAY_LINES = 5;
const DISPLAY_LINE_CHARACTERS = 200;
// A tail must not move the terminal's cursor or change its state, so only tab survives of the control characters.
const printable = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return character === "\t" || !(code < 0x20 || (code >= 0x7f && code <= 0x9f));
};

/** The last few non-blank lines of already-redacted text, cleaned and cut for one terminal row each. */
export const tailDisplayLines = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => [...line].filter(printable))
    .filter((characters) => characters.join("").trim().length > 0)
    .slice(-DISPLAY_LINES)
    .map((characters) => characters.slice(0, DISPLAY_LINE_CHARACTERS).join(""));
