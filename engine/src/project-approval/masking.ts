import {
  type ApprovalMask,
  type PendingApproval,
  reportApprovalMask,
  writeApproval,
  writeApprovals,
} from "@lando/landofile/approval-text";
import {
  RedactionService,
  createPayloadValues,
  createStandaloneRedactor,
  redactKnownValues,
} from "@lando/redaction/service";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect, Option } from "effect";

type PendingItems = Parameters<typeof writeApprovals>[0];

/** An error's items, for code that can fail with one: it writes nothing out until the error is built. */
export type ReportApprovals = (items: PendingItems) => HostApprovalRequiredError["items"];

const reportMask = Effect.gen(function* () {
  const redaction = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: yield* HostEnvironment };
  return reportApprovalMask(
    Option.isSome(redaction)
      ? yield* redaction.value.forProfile("secrets", options)
      : createStandaloneRedactor("secrets", options),
  );
});

export const reportApprovals: Effect.Effect<ReportApprovals> = Effect.map(
  reportMask,
  (mask) => (items: PendingItems) => writeApprovals(items, mask),
);

export const itemsForReport = (items: readonly PendingApproval[]) =>
  Effect.map(reportMask, (mask) => items.map((item) => writeApproval(item, mask)));

/**
 * Items for whoever decides on them. A project's own text is never hidden, not even what looks like a
 * secret, because it could be the part that matters. Only secret values of the user's environment are.
 */
export const itemsForDecision = (items: PendingItems) =>
  Effect.map(HostEnvironment, (sourceEnv): HostApprovalRequiredError["items"] => {
    const values = createPayloadValues([], { sourceEnv });
    const text = (value: string) => redactKnownValues(values, value);
    const mask: ApprovalMask = { text, assigned: (_name, value) => text(value), line: (line) => line };
    return writeApprovals(items, mask);
  });

/** Lint's words for something that `lando app:trust` or a yes would approve. */
export const lintMessages = (items: readonly PendingApproval[]) =>
  Effect.map(itemsForReport(items), (written) =>
    written.map(({ detail }) =>
      ["Lando asks before it does this on your computer:", ...detail.map((line) => `  ${line}`)].join("\n"),
    ),
  );
