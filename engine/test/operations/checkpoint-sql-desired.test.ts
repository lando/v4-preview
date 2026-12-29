import { expect, spyOn, test } from "bun:test";
import {
  AppId,
  type AppPlan,
  ProviderId,
  type ServicePlan,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  LandofileService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { restoreAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { alpha, beta, storeA, storeB } from "./checkpoint-plan-fixture.ts";
import { imageIdOf, unstamped, versionedService } from "./data-version-support.ts";

const select = (plan: AppPlan, change: (database: ServicePlan) => ServicePlan) => {
  const database = plan.services[beta];
  if (database === undefined) throw new Error("Missing fixture server.");
  return makeExecutableAppPlanFixture({
    ...plan,
    services: { ...plan.services, [beta]: change(database) },
  });
};

const expectRefusal = async <A, E>(
  provider: RuntimeProviderShape,
  restore: Effect.Effect<A, E>,
  tag = "SqlRecoveryUnavailableError",
) => {
  const writes = [
    spyOn(provider, "suspend"),
    spyOn(provider, "snapshotVolume"),
    spyOn(provider, "restoreVolume"),
    spyOn(provider, "exportVolume"),
    spyOn(provider, "importVolume"),
    spyOn(provider, "buildArtifact"),
    spyOn(provider, "pullArtifact"),
    spyOn(provider, "run"),
    spyOn(provider, "apply"),
  ];
  try {
    const result = await Effect.runPromise(Effect.result(restore));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: tag, ...(tag === "SqlRecoveryUnavailableError" && { service: beta }) },
    });
    for (const operation of writes) expect(operation).not.toHaveBeenCalled();
  } finally {
    for (const operation of writes) operation.mockRestore();
  }
};

test.each([false, true])(
  "a switch to PostgreSQL 17 at confirmation vetoes the 16 restore (noSnapshot: %s)",
  (noSnapshot) =>
    withApp(async ({ applied, capture, provider, provide, runtimes, snapshots }) => {
      const saved = await capture();
      const before = await runtimes();
      const members = await snapshots();
      const desired = unstamped(makeExecutableAppPlanFixture(applied));
      let type = "postgres:16";
      let approved = false;
      const discover = Effect.sync(() => {
        expect(approved).toBe(true);
        return literalTestLandofile({ name: applied.name, services: { [beta]: { type } } }, applied.root);
      });
      const planner = AppPlanner.of({
        plan: ({ document }) => {
          const ref = document.services?.[beta]?.type;
          if (ref === undefined) return Effect.die("No selected PostgreSQL version.");
          return Effect.succeed(
            select(desired, (database) => ({ ...database, type: ref, artifact: { kind: "ref", ref } })),
          );
        },
      });
      const lookup = spyOn(provider, "findArtifact");
      const restore = (version: string) =>
        provide(
          restoreAppCheckpoint({ reference: saved.id, noSnapshot }, () =>
            Effect.sync(() => {
              if (!approved) expect(lookup).not.toHaveBeenCalled();
              approved = true;
              type = version;
            }),
          ).pipe(
            Effect.provideService(LandofileService, { discover }),
            Effect.provideService(AppPlanner, planner),
          ),
        );
      try {
        await expectRefusal(provider, restore("postgres:17"));
        expect(await snapshots()).toEqual(members);
        expect(await runtimes()).toEqual(before);
        const retried = await Effect.runPromise(restore("postgres:16"));
        expect(retried.restored).toContain(storeB);
      } finally {
        lookup.mockRestore();
      }
    }, "postgres"),
);

test.each(["id", "data", "provider", "service", "family", "store", "scope", "subpath"] as const)(
  "a change to the desired database %s cannot redirect a checkpoint restore",
  (change) =>
    withApp(async ({ applied, capture, provide, provider }) => {
      const saved = await capture();
      const plan = unstamped(makeExecutableAppPlanFixture(applied));
      const changed = () => {
        switch (change) {
          case "id":
            return { ...plan, id: AppId.make("other") };
          case "data":
            return { ...plan, identity: { ...planAppIdentity(plan), dataName: "other" } };
          case "provider":
            return { ...plan, provider: ProviderId.make("other") };
          case "service":
            return { ...plan, services: {} };
          case "family":
            return select(plan, (db) => {
              if (db.connection === undefined) throw new Error("Missing MariaDB connection.");
              return { ...db, type: "mysql", connection: { ...db.connection, family: "mysql" } };
            });
          case "scope":
            return { ...plan, stores: plan.stores.map((store) => ({ ...store, scope: "service" as const })) };
          case "store":
          case "subpath":
            return select(plan, (db) => ({
              ...db,
              mounts: db.mounts.map((mount) => ({ ...mount, [change]: "other" })),
            }));
          default:
            return change satisfies never;
        }
      };
      const desired = makeExecutableAppPlanFixture(changed());
      const restore = restoreAppCheckpoint({ reference: saved.id }).pipe(
        Effect.provideService(AppPlanner, { plan: () => Effect.succeed(desired) }),
      );
      const tag =
        change === "id"
          ? "AppResolveError"
          : change === "data" || change === "provider"
            ? "AppCheckpointConflictError"
            : "SqlRecoveryUnavailableError";
      await expectRefusal(provider, provide(restore), tag);
    }, "mariadb"),
);

test.each([
  ["postgres", { imageId: "fixture-image", env: { PG_MAJOR: "17" } }],
  ["mariadb", { imageId: imageIdOf("11.5"), env: { MARIADB_VERSION: "11.5.2" } }],
  ["postgres-unstamped", { imageId: "new-image" }],
  ["postgres-unstamped", {}],
  ["postgres", undefined],
] as const)("a stopped %s still needs compatible local image evidence (%j)", (layout, evidence) =>
  withApp(async ({ applied, capture, provide, provider, stop }) => {
    const saved = await capture();
    await stop(beta);
    const lookup = spyOn(provider, "findArtifact").mockImplementation(({ ref }) =>
      Effect.succeed(evidence && { ref, providerId: applied.provider, ...evidence }),
    );
    try {
      const restore = restoreAppCheckpoint({ reference: saved.id, services: [beta], noSnapshot: true });
      await expectRefusal(provider, provide(restore));
    } finally {
      lookup.mockRestore();
    }
  }, layout),
);

test("selecting the saved series again does not authorize resuming an applied PostgreSQL 17 holder", () =>
  withApp(async ({ applied, capture, faults, provider, provide }) => {
    const saved = await capture();
    const original = makeExecutableAppPlanFixture(applied);
    const newer = select(original, (db) =>
      versionedService({ ...db, mounts: [] }, { family: "postgres", image: "17", store: storeB }),
    );
    faults.databaseVersion = undefined;
    faults.databaseImage = imageIdOf("17");
    const restore = (current: AppPlan) =>
      provide(
        restoreAppCheckpoint({ reference: saved.id, noSnapshot: true }).pipe(
          Effect.updateService(RuntimeProviderRegistry, (registry) => ({
            ...registry,
            resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(current)),
          })),
        ),
      );
    await expectRefusal(provider, restore(newer));
    await Effect.runPromise(Effect.scoped(provider.apply(original, { reconcile: false })));
    faults.databaseImage = imageIdOf("16");
    expect((await Effect.runPromise(restore(original))).restored).toContain(storeB);
  }, "postgres"));

test("an older desired MariaDB patch is refused before stopping a compatible running server", () =>
  withApp(async ({ applied, capture, provide, provider, snapshots }) => {
    const saved = await capture();
    const members = await snapshots();
    const desired = select(unstamped(makeExecutableAppPlanFixture(applied)), (db) => ({
      ...db,
      artifact: { kind: "ref", ref: "mariadb:11.4.5" },
    }));
    const lookup = spyOn(provider, "findArtifact").mockImplementation(({ ref }) =>
      Effect.succeed({ ref, providerId: applied.provider, env: { MARIADB_VERSION: "11.4.5" } }),
    );
    try {
      const restore = restoreAppCheckpoint({ reference: saved.id }).pipe(
        Effect.provideService(AppPlanner, { plan: () => Effect.succeed(desired) }),
      );
      await expectRefusal(provider, provide(restore));
      expect(await snapshots()).toEqual(members);
    } finally {
      lookup.mockRestore();
    }
  }, "mariadb"));

test("a filtered volume restore never plans or inspects the unselected server image", () =>
  withApp(async ({ capture, provider, provide }) => {
    const saved = await capture();
    const lookup = spyOn(provider, "findArtifact");
    try {
      const result = await Effect.runPromise(
        provide(
          restoreAppCheckpoint({ reference: saved.id, services: [alpha] }).pipe(
            Effect.provideService(AppPlanner, { plan: () => Effect.die("No selected server.") }),
          ),
        ),
      );
      expect(result.restored).toEqual([storeA]);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  }, "postgres"));
