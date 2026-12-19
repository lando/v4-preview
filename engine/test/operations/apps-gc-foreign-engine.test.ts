import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { PathsService, type ProviderRuntimeSnapshot, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { EngineRecords, type RootRecordEvidence } from "../../src/providers/engine-records.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const engine = (fingerprint: string, endpoint: string) => ({ fingerprint, endpoint });

const at = (name: string): AppliedAppPlan => {
  const root = AbsolutePath.make(`/missing/apps-gc-foreign-${name}`);
  const recordedBase = appliedPlanRecord(plan);
  return makeAppliedAppPlanFixture({
    ...recordedBase,
    id: AppId.make(name),
    name,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    services: {},
    routes: [],
    fileSync: [],
    primaryService: plan.primaryService,
  });
};

const fixture = (
  options: {
    readonly classificationFails?: boolean;
    readonly identityUnknown?: boolean;
    readonly mixedForeign?: boolean;
  } = {},
) => {
  const harness = makeHarness();
  const paths = makeLandoPaths({ userDataRoot: harness.userDataRoot });
  const here = at("here");
  const elsewhere = at("elsewhere");
  const recorded = engine("engine-a", "unix:///old.sock");
  const current = engine("engine-b", "unix:///now.sock");
  const destroyed: string[] = [];
  let plans = [here, elsewhere];
  const provider = {
    ...TestRuntimeProvider,
    id: providerId,
    listArtifacts: () => Effect.succeed([]),
    getStatus: Effect.succeed({ state: "running" as const }),
    bringDown: (target: Parameters<typeof TestRuntimeProvider.bringDown>[0]) =>
      Effect.sync(() => {
        destroyed.push(target.app);
        plans = plans.filter((entry) => entry.id !== target.app);
        return {
          kind: "removed" as const,
          containers: [],
          volumesRemoved: { data: 0, cache: 0 },
        };
      }),
  };
  const snapshots = (): readonly ProviderRuntimeSnapshot[] => [
    {
      providerId,
      runtimeObservation: { state: "running" },
      appliedPlans: plans,
      services: plans
        .filter((entry) => entry.id !== "elsewhere")
        .map((entry) => ({
          app: entry.id,
          appRoot: entry.root,
          service: ServiceName.make("web"),
          providerId,
          status: "created" as const,
          publications: { status: "unknown" as const },
          containerId: `${entry.id}-web`,
          labels: { [LANDO_DATA_ROOT_LABEL]: paths.roots.userDataRoot },
        })),
      volumes: [],
    },
  ];
  const placement = (_id: ProviderId, root: AbsolutePath): RootRecordEvidence =>
    root === elsewhere.root
      ? {
          kind: "foreign",
          recorded,
          current,
          foreign: [{ engine: recorded, kind: "inventory", appRoots: [elsewhere.root] }],
        }
      : { kind: "observed", foreign: [] };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    appliedPlansFor: (root) => Effect.sync(() => plans.filter((entry) => entry.root === root)),
    appliedStateInventory: () => Effect.succeed({ plans, unreadable: [] }),
    resolveAppliedPlan: (root: AbsolutePath) => Effect.sync(() => plans.find((entry) => entry.root === root)),
    resolveTeardownEvidence: (root: AbsolutePath) =>
      Effect.sync(() => {
        const applied = plans.find((entry) => entry.root === root);
        return applied === undefined
          ? { kind: "absent" as const }
          : { kind: "applied" as const, plan: applied };
      }),
  });
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(PathsService, paths),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(
      EngineRecords,
      EngineRecords.of({
        groups: () => Effect.succeed(undefined),
        forget: () => Effect.succeed([]),
        observe: Effect.sync(() => ({
          snapshots: snapshots(),
          placement: (id: ProviderId, root: AbsolutePath) =>
            options.mixedForeign === true && root === elsewhere.root
              ? Effect.succeed({
                  kind: "observed" as const,
                  foreign: [{ engine: recorded, kind: "inventory" as const, appRoots: [elsewhere.root] }],
                })
              : options.identityUnknown === true && root === elsewhere.root
                ? Effect.succeed({
                    kind: "unavailable" as const,
                    reason: "identity" as const,
                    recorded: [recorded],
                    foreign: [],
                  })
                : options.classificationFails === true && root === elsewhere.root
                  ? Effect.fail(
                      new ProviderUnavailableError({
                        providerId,
                        operation: "resource-ownership",
                        message: "Ownership inventory could not be read.",
                        remediation: "Repair the inventory and retry.",
                      }),
                    )
                  : Effect.sync(() => placement(id, root)),
        })),
      }),
    ),
  );
  return { layer, destroyed, here, elsewhere, recorded, current };
};

test("a root recorded on another engine is reported with both endpoints and never pruned", async () => {
  const f = fixture();
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));

  // Then the report names the engine that holds the root, and claims no observation of it.
  const foreign = prepared.report.candidates.find((candidate) => candidate.root === f.elsewhere.root);
  expect(foreign?.foreignEngines).toEqual([{ providerId, recorded: f.recorded, current: f.current }]);
  expect(foreign?.runtimeObserved).toBe(false);
  const own = prepared.report.candidates.find((candidate) => candidate.root === f.here.root);
  expect(own?.foreignEngines).toBeUndefined();
  expect(own?.runtimeObserved).toBe(true);
  // One snapshot per provider, even though the classifier reads the same evaluation.
  expect(f.destroyed).toEqual([]);

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const elsewhere = pruned.roots.find((root) => root.root === f.elsewhere.root);
  expect(elsewhere?.outcome).toBe("retained");
  expect(elsewhere?.reason).toContain(f.recorded.endpoint);
  expect(elsewhere?.reason).toContain(f.current.endpoint);
  // The named command carries the real root and provider, so it can be run as printed.
  expect(elsewhere?.reason).toContain(
    `lando destroy --root ${f.elsewhere.root} --provider=${providerId} --keep-data --yes`,
  );
  expect(elsewhere?.reason).not.toContain("<id>");
  // The root this engine does hold is handled normally.
  const here = pruned.roots.find((root) => root.root === f.here.root);
  expect(here?.outcome).toBe("destroyed");
  expect(f.destroyed).toEqual([f.here.id]);
});

test("a failed classification retains the root instead of treating it as observed", async () => {
  const f = fixture({ classificationFails: true });
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));
  const unclassified = prepared.report.candidates.find((candidate) => candidate.root === f.elsewhere.root);
  // A read that failed is unknown, never an observation of this engine.
  expect(unclassified?.runtimeObserved).toBe(false);
  expect(unclassified?.foreignEngines).toBeUndefined();

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const retained = pruned.roots.find((root) => root.root === f.elsewhere.root);
  expect(retained?.outcome).toBe("retained");
  // Unknown is not foreign: the reason asks for the engine, never for a forget-only destroy.
  expect(retained?.reason).toContain("Start or reconnect that engine and rerun `lando apps:gc --prune`");
  expect(retained?.reason).not.toContain("lando destroy");
  // Nothing was dispatched for it; the root this engine holds is still pruned.
  expect(f.destroyed).toEqual([f.here.id]);
});

test("an unattributed-identity engine is unknown, never a forget-only destroy", async () => {
  const f = fixture({ identityUnknown: true });
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));
  const unverified = prepared.report.candidates.find((candidate) => candidate.root === f.elsewhere.root);
  // The recorded engine is named in the classification, but nothing may claim it is foreign.
  expect(unverified?.runtimeObserved).toBe(false);
  expect(unverified?.foreignEngines).toBeUndefined();

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const retained = pruned.roots.find((root) => root.root === f.elsewhere.root);
  expect(retained?.outcome).toBe("retained");
  expect(retained?.reason).toContain("Start or reconnect that engine and rerun `lando apps:gc --prune`");
  expect(retained?.reason).not.toContain("lando destroy");
  expect(f.destroyed).toEqual([f.here.id]);
});

test("a root this engine partly holds and another engine also holds is retained", async () => {
  const f = fixture({ mixedForeign: true });
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));
  const mixed = prepared.report.candidates.find((candidate) => candidate.root === f.elsewhere.root);
  // The other engine's holding is reported and the root is not called observed.
  expect(mixed?.foreignEngines).toEqual([{ providerId, recorded: f.recorded }]);
  expect(mixed?.runtimeObserved).toBe(false);

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const retained = pruned.roots.find((root) => root.root === f.elsewhere.root);
  expect(retained?.outcome).toBe("retained");
  // Mixed: the destroy removes this engine's leftovers and forgets the other engine's records, and
  // no reconnect suggestion appears because reconnecting cannot converge.
  expect(retained?.reason).toContain(
    `lando destroy --root ${f.elsewhere.root} --provider=${providerId} --keep-data --yes`,
  );
  expect(retained?.reason).toContain(
    "forgets the other engine's records for lando, which removes nothing on that engine",
  );
  expect(retained?.reason).toContain("keeps being reported until every one has run");
  expect(retained?.reason).not.toContain("Reconnect to that engine and retry");
  expect(f.destroyed).toEqual([f.here.id]);
});

test("an inventory-only root is never swept on this engine's silence", async () => {
  const f = fixture();
  const inventoryOnly = "/missing/apps-gc-foreign-inventory-only";
  const prepared = await Effect.runPromise(prepareAppsGc({}, { prune: true }).pipe(Effect.provide(f.layer)));
  expect(prepared.report.candidates.map((candidate) => candidate.root)).not.toContain(inventoryOnly);
  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  expect(pruned.roots.map((root) => root.root)).not.toContain(inventoryOnly);
  expect(f.destroyed).toEqual([f.here.id]);
});
