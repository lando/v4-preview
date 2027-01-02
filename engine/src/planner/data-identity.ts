import { mapFailures } from "@lando/sdk/command-result";
import { AppDataIdentityError } from "@lando/sdk/errors";
import { AbsolutePath, type AppIdentity } from "@lando/sdk/schema";
import { type LandoRoots, StateStore } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Option, Schema } from "effect";
import { CORE_VERSION } from "../version.ts";
import { appDataIdentityKey, appDataIdentityLocation } from "./data-identity-location.ts";

/**
 * The owner key in the filename is a one-way hash. A missing-root sweep needs `appRoot`
 * to attribute the record; only a claim from that root can backfill it.
 */
export const AppDataIdentityRecord = Schema.Struct({
  name: Schema.String,
  appRoot: Schema.optionalKey(AbsolutePath),
});
export const appDataIdentityTransitions = defineTransitions<"absent" | "unlocated" | "present">()({
  record: { from: ["absent", "unlocated"], to: "present", settledIn: ["present"] },
  clear: { from: ["unlocated", "present"], to: "absent", settledIn: ["absent"] },
});

const migrateAppDataIdentity = (raw: unknown, version: number): typeof AppDataIdentityRecord.Type => {
  if (version !== 1) throw new Error(`Unsupported app-data-identity envelope version ${version}.`);
  return Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(raw);
};

export const appDataIdentityBucketSpecForKey = (key: string) => {
  const { root, namespace, version } = appDataIdentityLocation(key);
  return {
    root,
    namespace,
    key,
    schema: AppDataIdentityRecord,
    version,
    onVersionMismatch: migrateAppDataIdentity,
    codec: "json" as const,
    lock: "advisory" as const,
    onCorrupt: "fail" as const,
  };
};

export const appDataIdentityBucketSpec = (identity: AppIdentity) =>
  appDataIdentityBucketSpecForKey(appDataIdentityKey(identity.ownerKey));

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

/** The store of a host that provides none, such as an embedder's planner. */
export const planningStateStore = Effect.fnUntraced(function* (roots?: LandoRoots) {
  const provided = yield* Effect.serviceOption(StateStore);
  return Option.isSome(provided)
    ? provided.value
    : yield* StateStore.pipe(
        Effect.provide(
          roots === undefined
            ? DiskStateStore.layerWith({ writer: CORE_VERSION })
            : DiskStateStore.layerAt(roots, { writer: CORE_VERSION }),
        ),
      );
});

export const readAppDataIdentity = Effect.fn("AppDataIdentity.read")(function* (
  identity: AppIdentity,
  roots?: LandoRoots,
) {
  const store = yield* planningStateStore(roots);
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

/** Backfilling the root never changes the first claimant's data name. */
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
