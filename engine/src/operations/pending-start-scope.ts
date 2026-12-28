import { FileSyncStartError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import { Effect } from "effect";
import { activationWaves } from "../lifecycle/activation-waves.ts";
import { type PendingStart, digest, recordedStartCommand } from "./accelerated-start-record.ts";
import { parkedServiceNames } from "./parked-start.ts";

/** Whether an operation on `selected` covers exactly the services the unfinished start recorded. */
export const sameStartSelection = (record: PendingStart, selected: AppPlanBase, scoped: boolean): boolean => {
  const services = scoped ? Object.values(selected.services).map(({ name }) => name) : undefined;
  return (
    digest(services ?? null) === digest(record.services ?? null) &&
    digest(parkedServiceNames(selected)) === digest(record.parkedServices ?? [])
  );
};

/** Refuses a different explicit selection while an unfinished start has waves left to apply. */
export const requirePendingStartScope = Effect.fnUntraced(function* (
  pending: { readonly record: PendingStart; readonly plan: AppPlanBase },
  selected: AppPlanBase,
  scoped: boolean,
) {
  const { record } = pending;
  if (
    !scoped ||
    record.phase !== "apply-intent" ||
    sameStartSelection(record, selected, scoped) ||
    (yield* activationWaves(pending.plan)).length <= 1
  )
    return;
  const command = recordedStartCommand(record);
  return yield* new FileSyncStartError({
    engineId: record.engineId,
    message: `The earlier \`${command}\` did not finish. Its prepared sessions cover a different service selection.`,
    remediation: `Finish that start with \`${command}\`, or run \`lando destroy --keep-data\` before changing the selection.`,
  });
});
