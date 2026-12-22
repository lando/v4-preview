import { mapFailures } from "@lando/sdk/command-result";
import { AppDataIdentityError } from "@lando/sdk/errors";
import { AbsolutePath, type AppIdentity } from "@lando/sdk/schema";
import { type LandoRoots, StateStore } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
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
export const APP_DATA_IDENTITY_VERSION = 2;
export const appDataIdentityTransitions = defineTransitions<"absent" | "unlocated" | "present">()({
  record: { from: ["absent", "unlocated"], to: "present", settledIn: ["present"] },
  clear: { from: ["unlocated", "present"], to: "absent", settledIn: ["absent"] },
});

const migrateAppDataIdentity = (raw: unknown, version: number): typeof AppDataIdentityRecord.Type => {
  if (version !== 1) throw new Error(`Unsupported app-data-identity envelope version ${version}.`);
  return Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(raw);
};

export const appDataIdentityBucketSpecForKey = (key: string) => ({
  root: "userData" as const,
  namespace: "app-data-identity",
  key,
  schema: AppDataIdentityRecord,
  version: APP_DATA_IDENTITY_VERSION,
  onVersionMismatch: migrateAppDataIdentity,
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
  operation: "record" | "clear",
  next: (current: typeof AppDataIdentityRecord.Type | null) => typeof AppDataIdentityRecord.Type | null,
) =>
  Effect.flatMap(StateStore, (store) => store.open(appDataIdentityBucketSpec(identity))).pipe(
    Effect.flatMap((bucket) =>
      bucket.mutate<boolean, AppDataIdentityError>((current) => {
        const state = current === null ? "absent" : current.appRoot === undefined ? "unlocated" : "present";
        const plan = planTransition(appDataIdentityTransitions, operation, state, () => next(current));
        switch (plan._tag) {
          case "Illegal":
            return Effect.fail(identityFailure(identity));
          case "Keep":
            return Effect.succeed({ _tag: "Keep" as const, result: false });
          case "Write":
            return Effect.succeed(
              plan.value === null
                ? { _tag: "Remove" as const, result: true }
                : { _tag: "Set" as const, value: plan.value, result: true },
            );
          default:
            return plan satisfies never;
        }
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
  yield* transitionAppDataIdentity(identity, "record", (current) => ({
    name: current?.name ?? name,
    appRoot: identity.appRoot,
  }));
});

export const clearAppDataIdentity = Effect.fn("AppDataIdentity.clear")(function* (identity: AppIdentity) {
  return yield* transitionAppDataIdentity(identity, "clear", () => null);
});
