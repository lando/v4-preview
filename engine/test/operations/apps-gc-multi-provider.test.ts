import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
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
  assertDestroyCommandsPairProviders,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
  printedDestroyCommands,
} from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prepareAppsGc } from "../../src/operations/apps-gc.ts";
import { EngineRecords, type RootRecordEvidence } from "../../src/providers/engine-records.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const dockerId = ProviderId.make("docker");
const podmanId = ProviderId.make("podman");
const engine = (fingerprint: string, endpoint: string) => ({ fingerprint, endpoint });

const at = (name: string, provider: ProviderId = dockerId): AppliedAppPlan => {
  const root = AbsolutePath.make(`/missing/apps-gc-multi-${name}`);
  const recordedBase = appliedPlanRecord(plan);
  return makeAppliedAppPlanFixture({
    ...recordedBase,
    id: AppId.make(name),
    name,
    root,
    provider,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
    services: {},
    routes: [],
    fileSync: [],
    primaryService: plan.primaryService,
  });
};

/**
 * One root both a `docker` and a `podman` record hold after a switch. `docker` either still holds
 * leftovers here (mixed) or could not be classified at all (unavailable).
 */
const fixture = (docker: "mixed" | "unavailable") => {
  const harness = makeHarness();
  const paths = makeLandoPaths({ userDataRoot: harness.userDataRoot });
  const own = at("own");
  const shared = at("shared");
  const podmanOnly = at("podman-only", podmanId);
  // The same missing root recorded by two providers, each with its own applied plan.
  const sharedOnDocker = shared;
  const sharedOnPodman = at("shared", podmanId);
  const recorded = engine("engine-a", "unix:///old.sock");
  const current = engine("engine-b", "unix:///now.sock");
  const destroyed: string[] = [];
  let plans = [own, sharedOnDocker, sharedOnPodman, podmanOnly];
  const makeProvider = (id: ProviderId) => ({
    ...TestRuntimeProvider,
    id,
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
  });
  const providers = new Map<ProviderId, ReturnType<typeof makeProvider>>([
    [dockerId, makeProvider(dockerId)],
    [podmanId, makeProvider(podmanId)],
  ]);
  const plansFor = (id: ProviderId) => plans.filter((entry) => entry.provider === id);
  const snapshots = (): readonly ProviderRuntimeSnapshot[] =>
    [dockerId, podmanId].map((providerId) => ({
      providerId,
      runtimeObservation: { state: "running" },
      appliedPlans: plansFor(providerId),
      services: plansFor(providerId)
        .filter((entry) => entry.id === own.id)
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
    }));
  const placement = (id: ProviderId, root: AbsolutePath): RootRecordEvidence => {
    if (root === podmanOnly.root)
      return {
        kind: "foreign",
        recorded,
        current,
        foreign: [{ engine: recorded, kind: "inventory", appRoots: [podmanOnly.root] }],
      };
    if (root !== shared.root) return { kind: "observed", foreign: [] };
    if (id === podmanId)
      return {
        kind: "foreign",
        recorded,
        current,
        foreign: [{ engine: recorded, kind: "inventory", appRoots: [shared.root] }],
      };
    return docker === "unavailable"
      ? { kind: "unavailable", reason: "identity", recorded: [recorded], foreign: [] }
      : { kind: "observed", foreign: [] };
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([dockerId, podmanId]),
    select: (target) => {
      const id = target === undefined || typeof target === "string" ? target : target.provider;
      const provider = providers.get(ProviderId.make(String(id ?? dockerId)));
      if (provider === undefined) throw new Error("unknown provider in fixture");
      return Effect.succeed(provider);
    },
    appliedPlansFor: (root) => Effect.sync(() => plans.filter((entry) => entry.root === root)),
    appliedStateInventory: (id) =>
      Effect.succeed({ plans: plansFor(ProviderId.make(String(id))), unreadable: [] }),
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
          placement: (id: ProviderId, root: AbsolutePath) => Effect.sync(() => placement(id, root)),
        })),
      }),
    ),
  );
  return { layer, destroyed, own, podmanOnly, shared, recorded, current };
};

test("a foreign and an observed provider on one root name a command for each", async () => {
  const f = fixture("mixed");
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));
  const shared = prepared.report.candidates.find((candidate) => candidate.root === f.shared.root);
  // One provider answered for this engine, so the root is mixed even though the other is foreign.
  expect(shared?.foreignOnly).toBeUndefined();
  expect(shared?.unverifiedProviders).toBeUndefined();

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const retained = pruned.roots.find((root) => root.root === f.shared.root);
  expect(retained?.outcome).toBe("retained");
  expect(printedDestroyCommands(retained?.reason ?? "")).toEqual([
    `\`lando destroy --root ${f.shared.root} --provider=docker --keep-data --yes\``,
    `\`lando destroy --root ${f.shared.root} --provider=podman --keep-data --yes\``,
  ]);
  expect(retained?.reason).toContain("this engine still holds leftovers");
  expect(retained?.reason).toContain("removes this engine's leftovers for docker");
  expect(retained?.reason).toContain("forgets podman's records; nothing is removed on that engine");
  expect(retained?.reason).toContain("keeps being reported until every one has run");
  expect(retained?.reason).not.toContain("recorded only on");
  const podmanOnly = pruned.roots.find((root) => root.root === f.podmanOnly.root);
  expect(printedDestroyCommands(podmanOnly?.reason ?? "")).toEqual([
    `\`lando destroy --root ${f.podmanOnly.root} --provider=podman --keep-data --yes\``,
  ]);
  const ownership = [
    { providerId: "docker", roots: [String(f.own.root), String(f.shared.root)] },
    { providerId: "podman", roots: [String(f.shared.root), String(f.podmanOnly.root)] },
  ];
  for (const { reason } of pruned.roots) assertDestroyCommandsPairProviders(reason, ownership);
  expect(f.destroyed).toEqual([f.own.id]);
});

test("a foreign provider and an unverified provider both appear in the reason", async () => {
  const f = fixture("unavailable");
  const prepared = await Effect.runPromise(prepareAppsGc({}, {}).pipe(Effect.provide(f.layer)));
  const shared = prepared.report.candidates.find((candidate) => candidate.root === f.shared.root);
  expect(shared?.foreignOnly).toBe(true);
  expect(shared?.unverifiedProviders).toEqual([dockerId]);

  const pruned = await Effect.runPromise(prepared.prune.pipe(Effect.provide(f.layer)));
  const retained = pruned.roots.find((root) => root.root === f.shared.root);
  expect(retained?.outcome).toBe("retained");
  // The foreign engine keeps its forget-only command, and the unverified provider is not dropped.
  expect(retained?.reason).toContain(
    `lando destroy --root ${f.shared.root} --provider=podman --keep-data --yes`,
  );
  expect(retained?.reason).toContain("forgets podman's records; nothing is removed on that engine");
  expect(retained?.reason).not.toContain("recorded only on");
  expect(retained?.reason).not.toMatch(/`lando destroy[^`]*`\s*(?:or|and)\s*`lando destroy/u);
  expect(retained?.reason).toContain("docker could not be verified");
  expect(retained?.reason).toContain("Start or reconnect it and rerun `lando apps:gc --prune`");
  expect(retained?.reason).not.toContain("this engine still holds leftovers");
  expect(f.destroyed).toEqual([f.own.id]);
});
