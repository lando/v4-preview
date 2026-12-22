import { mapFailures } from "@lando/sdk/command-result";
import { AppDataIdentityError } from "@lando/sdk/errors";
import { AbsolutePath, type AppIdentity } from "@lando/sdk/schema";
import { type LandoRoots, StateStore } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Option, Schema } from "effect";
import { CORE_VERSION } from "../version.ts";

/**
 * The folder's first data name. `appRoot` names the folder the record belongs to so a
 * missing-root sweep can attribute it; records written before it was recorded carry no
 * root and stay unattributable until the folder's next claim backfills it. The owner key
 * in the filename is a one-way hash of the root, so it cannot substitute.
 */
export const AppDataIdentityRecord = Schema.Struct({
  name: Schema.String,
  appRoot: Schema.optionalKey(AbsolutePath),
});
export const appDataIdentityTransitions = defineTransitions<"absent" | "present">()({
  record: { from: ["absent"], to: "present", settledIn: ["present"] },
  locate: { from: ["present"], settledIn: ["absent"] },
  clear: { from: ["present"], to: "absent", settledIn: ["absent"] },
});

export const appDataIdentityBucketSpecForKey = (key: string) => ({
  root: "userData" as const,
  namespace: "app-data-identity",
  key,
  schema: AppDataIdentityRecord,
  version: 1,
  codec: "json" as const,
  lock: "advisory" as const,
  onCorrupt: "fail" as const,
});

export const appDataIdentityBucketSpec = (identity: AppIdentity) =>
  appDataIdentityBucketSpecForKey(`${identity.ownerKey}.json`);

const identityFailure = (identity: AppIdentity, cause?: unknown) =>
  new AppDataIdentityError({
    appRoot: identity.appRoot,
    ...(cause === undefined ? {} : { cause }),
    message: "The folder's data identity could not be read or updated safely.",
    remediation: storeErrorRemediation(
      cause,
      "Restore the app-data-identity record from a backup or correct its permissions, then retry. Do not remove it while the folder still owns data volumes.",
    ),
  });

export const readAppDataIdentity = Effect.fn("AppDataIdentity.read")(function* (
  identity: AppIdentity,
  roots?: LandoRoots,
) {
  const provided = yield* Effect.serviceOption(StateStore);
  const store = Option.isSome(provided)
    ? provided.value
    : yield* StateStore.pipe(
        Effect.provide(
          roots === undefined
            ? DiskStateStore.layerWith({ writer: CORE_VERSION })
            : DiskStateStore.layerAt(roots, { writer: CORE_VERSION }),
        ),
      );
  return yield* store.open(appDataIdentityBucketSpec(identity)).pipe(
    Effect.flatMap((bucket) => bucket.get),
    mapFailures((cause) => identityFailure(identity, cause)),
  );
});

const transitionAppDataIdentity = (
  identity: AppIdentity,
  operation: "record" | "locate" | "clear",
  next: (current: typeof AppDataIdentityRecord.Type | null) => typeof AppDataIdentityRecord.Type | null,
) =>
  Effect.flatMap(StateStore, (store) => store.open(appDataIdentityBucketSpec(identity))).pipe(
    Effect.flatMap((bucket) =>
      bucket.transition({
        transitions: appDataIdentityTransitions,
        operation,
        state: (current) => (current === null ? "absent" : "present"),
        next: (_to, current) => next(current),
        illegal: () => identityFailure(identity),
      }),
    ),
    mapFailures((cause) => identityFailure(identity, cause)),
  );

/**
 * Claim the folder's data name when absent; the first claim wins. A record that
 * predates root attribution gains its root here without changing the claimed name.
 */
export const recordAppDataIdentity = Effect.fn("AppDataIdentity.record")(function* (
  identity: AppIdentity,
  name: string,
) {
  const current = yield* readAppDataIdentity(identity);
  if (current === null) {
    yield* transitionAppDataIdentity(identity, "record", () => ({ name, appRoot: identity.appRoot }));
  } else if (current.appRoot === undefined) {
    // Backfill only a legacy record with no root; a record naming a different
    // root is misplaced evidence for gc to report, not ours to reattribute.
    yield* transitionAppDataIdentity(identity, "locate", (stored) =>
      stored === null || stored.appRoot !== undefined ? stored : { ...stored, appRoot: identity.appRoot },
    );
  }
});

export const clearAppDataIdentity = Effect.fn("AppDataIdentity.clear")(function* (identity: AppIdentity) {
  yield* transitionAppDataIdentity(identity, "clear", () => null);
});
