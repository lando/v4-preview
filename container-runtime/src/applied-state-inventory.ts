import { readdir } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import { type ProviderUnavailableError, isErrnoCode } from "@lando/sdk/errors";
import {
  type AppCoordinate,
  type AppliedStateInventory,
  appliedPlanKey,
  appliedPlanKeyApp,
  isScratchApp,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import type { AppliedPlanRead } from "./applied-state-read.ts";
import { unreadableEntryFromRead } from "./applied-state-read.ts";

export const APPLIED_PLAN_NAMESPACE = "applied-plans";

export const appliedPlansDir = (stateDir: string): string =>
  `${stateDir.replace(/\/+$/u, "")}/${APPLIED_PLAN_NAMESPACE}`;

/** One app's record below the plugin state root. */
export const appliedPlanStorePath = (app: AppCoordinate): string =>
  `${APPLIED_PLAN_NAMESPACE}/${appliedPlanKey(app)}.json`;

export const appliedPlanPath = (stateDir: string, app: AppCoordinate): string =>
  `${appliedPlansDir(stateDir)}/${appliedPlanKey(app)}.json`;

export const listAppliedPlanInventory = (
  stateDir: string,
  inspect: (app: AppCoordinate) => Effect.Effect<AppliedPlanRead>,
  onError: (cause: unknown) => ProviderUnavailableError,
) =>
  Effect.tryPromise({ try: () => readdir(appliedPlansDir(stateDir)), catch: (cause) => cause }).pipe(
    Effect.catchIf(
      (cause: unknown) => isErrnoCode(cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
    mapFailures(onError),
    Effect.map((entries) =>
      entries.flatMap((entry) => (entry.endsWith(".json") ? [appliedPlanKeyApp(entry.slice(0, -5))] : [])),
    ),
    Effect.flatMap((apps) =>
      Effect.forEach(apps, (app) =>
        inspect(app).pipe(
          Effect.flatMap((read) => {
            if (read.status !== "missing" || isScratchApp(app)) return Effect.succeed({ app, read });
            // The bare file may hold a scratch plan an older Lando wrote; its own file wins.
            const scratch: AppCoordinate = { id: app.id, kind: "scratch" };
            return apps.some((other) => appliedPlanKey(other) === appliedPlanKey(scratch))
              ? Effect.succeed({ app, read })
              : inspect(scratch).pipe(Effect.map((older) => ({ app: scratch, read: older })));
          }),
        ),
      ),
    ),
    Effect.map(appliedPlanInventoryFromReads),
  );

export const appliedPlanInventoryFromReads = (
  reads: ReadonlyArray<{ readonly app: AppCoordinate; readonly read: AppliedPlanRead }>,
): AppliedStateInventory => ({
  plans: reads.flatMap(({ read }) => (read.status === "readable" ? [read.plan] : [])),
  unreadable: reads.flatMap(({ app, read }) =>
    read.status === "unreadable" || read.status === "newer-version"
      ? [unreadableEntryFromRead(read, app)]
      : [],
  ),
});
