import {
  RedactionService,
  createPayloadValues,
  createStandaloneRedactor,
  redactKnownValues,
} from "@lando/redaction/service";
import type { HostApprovalItem, HostApprovalRequest } from "@lando/sdk/errors";
import { maskHostApprovalItem } from "@lando/sdk/renderer";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect, Option } from "effect";

/** Mask for text that leaves the terminal: known secret values and everything that looks like one. */
const reportMask = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: yield* HostEnvironment };
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", options)
    : createStandaloneRedactor("secrets", options);
  return (text: string) => redactor.redactString(text);
});

/** Mask for a question: known secret values only, since a pattern could hide a command from who judges it. */
const promptMask = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: yield* HostEnvironment };
  const values = Option.isSome(redaction)
    ? yield* redaction.value.payloadValues(options)
    : createPayloadValues([], options);
  return (text: string) => redactKnownValues(values, text);
});

export const itemsForReport = <Item extends HostApprovalItem>(items: readonly Item[]) =>
  Effect.map(reportMask, (mask) => items.map((item) => maskHostApprovalItem(item, mask)));

export const itemsForPrompt = <Item extends HostApprovalItem>(items: readonly Item[]) =>
  Effect.map(promptMask, (mask) => items.map((item) => maskHostApprovalItem(item, mask)));

/** Lint's words for something that `lando app:trust` or a yes would approve. */
export const lintMessages = (items: readonly HostApprovalRequest[]) =>
  Effect.map(itemsForReport(items), (masked) =>
    masked.map(({ detail }) =>
      [
        "Lando asks before it does this on your computer:",
        ...detail.split("\n").map((line) => `  ${line}`),
      ].join("\n"),
    ),
  );
