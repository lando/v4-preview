import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { makeRedactionService } from "@lando/redaction/service";
import type { LandofileEventsOutcome } from "@lando/sdk/app";
import {
  AppResolveError,
  LandofileEventsSkippedError,
  LandofileValidationError,
  ProviderUnavailableError,
  ShellExecError,
} from "@lando/sdk/errors";
import { type LandoEvent, LandoEvent as LandoEventSchema } from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type BringDownOptions,
  type BringDownOutcome,
  type LandofileShape,
  PortablePath,
  ProviderId,
  ServiceName,
  type VolumeInfo,
  appIdentityKey,
  appliedPlanRecord,
  normalizeAppSlug,
} from "@lando/sdk/schema";
import type { AppliedOrphanGroup, ExecChunk, ListFilter, ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  AppPlanner,
  BuildOrchestrator,
  EventService,
  InteractionService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  ShellRunner,
  StateStore,
  ToolingEngine,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeAppliedAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { heldVolumeLocks } from "@lando/state-store/volume-lock";
import { Cause, Effect, Exit, Layer, Schema, Stream } from "effect";
import {
  type ResolvedAppTarget,
  resolveDesiredAppTarget,
  withResolvedCwd,
} from "../../src/landofile/app-resolution.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import {
  serviceCertificatePaths,
  serviceCertificatesOwnerDir,
} from "../../src/lifecycle/service-certificate-paths.ts";
import { beginOrResumeAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import {
  teardownDesiredOrUnchanged,
  withTeardownResolution,
} from "../../src/operations/applied-state-target.ts";
import { destroyApp, destroyAppAtRoot, destroyAppForTarget } from "../../src/operations/destroy.ts";
import { stopApp, stopAppForTarget } from "../../src/operations/stop.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { TeardownProvider } from "../../src/providers/app-placement.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as LandofileLive from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import { compileAuthoredEventPlan } from "../authored-invocations.ts";
import { testEnvironmentResolverLayerFor } from "../environment-values.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";
import { web } from "./destroy-progress-topology-support.ts";

const providerId = ProviderId.make("lando");
const isolatedDataRoot = mkdtempSync(join(tmpdir(), "lando-applied-teardown-data-"));
afterAll(() => rm(isolatedDataRoot, { recursive: true, force: true }));

for (const kind of ["applied", "orphans", "absent"] as const) {
  test(`dispatches only the ${kind} handler when teardown evidence is ${kind}`, async () => {
    await withTempRoot(async (root) => {
      // Given
      const calls: string[] = [];
      const harness = makeLayer(
        kind === "applied"
          ? { appliedPlan: planAt(root) }
          : kind === "orphans"
            ? { orphans: [orphanGroup({ root, services: ["web"] })] }
            : {},
      );
      const handler = (name: string) =>
        Effect.sync(() => {
          calls.push(name);
          return name;
        });
      // When
      const result = await Effect.runPromise(
        withResolvedCwd(
          root,
          withTeardownResolution({
            owned: () => handler("owned"),
            applied: () => handler("applied"),
            orphans: () => handler("orphans"),
            absent: () => handler("absent"),
          }),
        ).pipe(Effect.provide(harness.layer)),
      );
      // Then
      expect(result).toBe(kind);
      expect(calls).toEqual([kind]);
    });
  });
}

for (const landofilePresent of [true, false]) {
  test(`handles desired resolution failure when landofilePresent is ${landofilePresent}`, async () => {
    await withTempRoot(async (root) => {
      // Given
      const harness = makeLayer({});
      const calls: string[] = [];
      const effect = teardownDesiredOrUnchanged(
        { kind: "absent", root: AbsolutePath.make(root), landofilePresent },
        () =>
          Effect.sync(() => {
            calls.push("desired");
            return "desired";
          }),
        (app) => `unchanged:${app}`,
        resolveDesiredAppTarget("available", "existing"),
      );
      // When
      const result = await Effect.runPromise(
        withResolvedCwd(root, effect).pipe(Effect.provide(harness.layer), Effect.result),
      );
      // Then
      expect(result).toMatchObject(
        landofilePresent
          ? { _tag: "Success", success: `unchanged:${basename(root)}` }
          : { _tag: "Failure", failure: invalidDesiredConfig },
      );
      expect(calls).toEqual([]);
    });
  });
}

test("calls onDesired when desired resolution succeeds", async () => {
  await withTempRoot(async (root) => {
    // Given
    const plan = currentTestPlan(planAt(root));
    const harness = makeLayer({ desiredPlan: plan });
    // When
    const result = await Effect.runPromise(
      withResolvedCwd(
        root,
        teardownDesiredOrUnchanged(
          { kind: "absent", root: AbsolutePath.make(root), landofilePresent: true },
          (desired) => Effect.succeed(desired.plan),
          () => planAt("/tmp/wrong"),
          resolveDesiredAppTarget("available", "existing"),
        ),
      ).pipe(Effect.provide(harness.layer)),
    );
    // Then
    expect(result).toEqual(plan);
  });
});

const ownerKey = (root: string): string => createHash("sha256").update(`owner\0${root}`).digest("hex");

const planAt = (root: string): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("applied-teardown"),
    name: "applied-teardown",
    slug: "applied-teardown",
    root: AbsolutePath.make(root),
    identity: { appRoot: AbsolutePath.make(root), ownerKey: ownerKey(root) },
    provider: providerId,
    services: {},
  });

const retainedPlanAt = (root: string): AppPlan => {
  const base = planAt(root);
  return withAcceleratedBind({ ...base, services: { [web.name]: web } }, web.name, {
    type: "bind",
    source: base.root,
    target: PortablePath.make("/app"),
    readOnly: false,
    realization: "accelerated",
    mountKey: "app-mount",
    excludes: [],
  });
};

const targetFor = (plan: AppPlan, root = plan.root): ResolvedAppTarget => ({
  plan,
  root,
  app: { kind: "user", id: plan.id, root },
});

const appliedPlanMismatches: ReadonlyArray<readonly [string, (plan: AppPlan) => AppPlan]> = [
  ["canonical root", (plan) => ({ ...plan, root: AbsolutePath.make("/tmp/other-root") })],
  ["owner key", (plan) => ({ ...plan, identity: { appRoot: plan.root, ownerKey: "different-owner" } })],
  ["provider", (plan) => ({ ...plan, provider: ProviderId.make("docker") })],
];

const invalidDesiredConfig = new LandofileValidationError({
  message: "The current Landofile is invalid.",
  remediation: "Fix the current Landofile before applying it.",
  file: ".lando.yml",
  issues: [{ path: [], message: "invalid test fixture" }],
});

const withTempRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-applied-teardown-")));
  await Bun.write(join(root, ".lando.yml"), "name: applied-teardown\n");
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const makeLayer = (input: {
  readonly appliedPlan?: AppPlanBase;
  readonly appliedPlans?: ReadonlyArray<AppPlanBase>;
  readonly desiredPlan?: AppPlan;
  readonly orphans?: ReadonlyArray<AppliedOrphanGroup>;
  readonly providerId?: string;
  readonly ambiguous?: boolean;
  readonly destroy?: () => Effect.Effect<void, ProviderUnavailableError>;
  readonly observed?: ReadonlyArray<ServiceRuntimeInfo>;
  readonly listFailure?: ProviderUnavailableError;
  readonly removalFailure?: ProviderUnavailableError;
  readonly ownershipFailure?: ProviderUnavailableError;
  /** Observed services whose container survives removal; every other one is reported removed. */
  readonly survivingServices?: ReadonlyArray<string>;
  /** The provider deletes a frozen, locked volume set itself, as every bundled provider does. */
  readonly exactVolumeTeardown?: boolean;
  /** Status every service reports on inspect; omitted keeps the test provider's own answer. */
  readonly inspectStatus?: "running" | "exited";
  /** The runtime reports idle and refuses inspection until teardown prepares it. */
  readonly idleRuntime?: boolean;
  /** The provider runs ephemeral one-offs, recording the physical-volume locks held during each. */
  readonly ephemeralRuns?: string[][];
}) => {
  const destroyCalls: AppPlanBase[] = [];
  const mutationOrder: string[] = [];
  const listFilters: ListFilter[] = [];
  const destroyTargets: Array<{
    readonly app: string;
    readonly hasPlan: boolean;
    readonly planRoot: string | undefined;
    readonly volumes: boolean;
  }> = [];
  const removedVolumes: Array<{ readonly store: string; readonly generation: string }> = [];
  const removalAttempts: Array<{ readonly service: string; readonly containerId: string | undefined }> = [];
  const desiredLoads: string[] = [];
  const evidenceRoots: string[] = [];
  const published: LandoEvent[] = [];
  let appliedPlan = input.appliedPlan === undefined ? undefined : appliedPlanRecord(input.appliedPlan);
  const inspectStatus = input.inspectStatus;
  let runtimeRunning = input.idleRuntime !== true;
  let runtimePreparations = 0;
  const provider = {
    ...TestRuntimeProvider,
    ...(input.exactVolumeTeardown === true ? { exactVolumeTeardown: true } : {}),
    ...(input.idleRuntime === true
      ? {
          getStatus: Effect.sync(() => ({
            state: runtimeRunning ? ("running" as const) : ("idle" as const),
          })),
          ensureReady: Effect.sync(() => {
            runtimePreparations += 1;
            runtimeRunning = true;
          }),
        }
      : {}),
    ...(inspectStatus === undefined
      ? {}
      : {
          inspect: (target: { readonly app: AppId; readonly service: ServiceName }) =>
            runtimeRunning
              ? Effect.succeed({
                  app: target.app,
                  service: target.service,
                  providerId,
                  publications: { status: "unknown" as const },
                  status: inspectStatus,
                })
              : Effect.fail(
                  new ProviderUnavailableError({
                    providerId,
                    operation: "inspect",
                    message: "The runtime is not running.",
                    remediation: "Start the runtime.",
                  }),
                ),
        }),
    ...(input.ephemeralRuns === undefined
      ? {}
      : {
          capabilities: { ...TestRuntimeProvider.capabilities, ephemeralServiceRun: true },
          runEphemeralService: () =>
            Stream.unwrap(
              Effect.map(heldVolumeLocks, (held) => {
                input.ephemeralRuns?.push([...held.keys()]);
                return Stream.make<ReadonlyArray<ExecChunk>>({ exitCode: 0 });
              }),
            ),
        }),
    id: input.providerId ?? "lando",
    list: (filter: ListFilter) =>
      Effect.sync(() => {
        listFilters.push(filter);
      }).pipe(
        Effect.andThen(
          input.listFailure === undefined
            ? Effect.succeed(input.observed ?? [])
            : Effect.fail(input.listFailure),
        ),
      ),
    bringDown: (target: { readonly app: string; readonly plan?: AppPlanBase }, options: BringDownOptions) =>
      Effect.sync(() => {
        mutationOrder.push("destroy");
        if (target.plan !== undefined) destroyCalls.push(target.plan);
        destroyTargets.push({
          app: String(target.app),
          hasPlan: target.plan !== undefined,
          planRoot: target.plan === undefined ? undefined : String(target.plan.root),
          volumes: options.containers === "remove" && options.volumes,
        });
      }).pipe(
        Effect.andThen(input.destroy?.() ?? Effect.void),
        Effect.andThen(
          Effect.sync((): BringDownOutcome => {
            const containers = Object.keys(target.plan?.services ?? {}).map((service) => ({
              service: ServiceName.make(service),
              containerId: `${service}-container`,
              action: options.containers === "stop" ? ("stopped" as const) : ("removed" as const),
            }));
            if (options.containers === "stop") return { kind: "stopped", containers };
            if (options.removeState !== false) appliedPlan = undefined;
            return { kind: "removed", containers, volumesRemoved: { data: 0, cache: 0 } };
          }),
        ),
      ),
    removeVolume: (ref: { readonly store: string }, expectedGeneration: string) =>
      Effect.sync(() => {
        removedVolumes.push({ store: ref.store, generation: expectedGeneration });
        return { outcome: "removed" as const };
      }),
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.sync(() => {
        mutationOrder.push(`remove:${observed.service}`);
        removalAttempts.push({ service: String(observed.service), containerId: observed.containerId });
        const survives =
          observed.containerId === undefined ||
          (input.survivingServices ?? []).includes(String(observed.service));
        return { service: observed.service, action: survives ? ("absent" as const) : ("removed" as const) };
      }).pipe(
        Effect.tap(() =>
          input.removalFailure === undefined ? Effect.void : Effect.fail(input.removalFailure),
        ),
      ),
  };
  const registry = makeTestRuntimeProviderRegistry({
    appliedPlansFor: (root: AbsolutePath) =>
      Effect.succeed(
        (input.appliedPlans ?? (appliedPlan === undefined ? [] : [appliedPlan]))
          .map((plan) => appliedPlanRecord(plan))
          .filter((plan) => plan.identity?.appRoot === root),
      ),
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    divergent: {
      resolveAppliedPlan: (_cwd: AbsolutePath) => Effect.succeed(appliedPlan),
      // Providers answer only for the root they are asked about. Either root field may match, so a
      // malformed plan still reaches the ownership validators under test.
      resolveTeardownEvidence: (root: AbsolutePath, app?: { readonly id: string }) => {
        evidenceRoots.push(root);
        if (input.ambiguous === true && app !== undefined) {
          const selected = (input.appliedPlans ?? []).find((plan) => plan.id === app.id);
          if (selected !== undefined)
            return Effect.succeed({ kind: "applied" as const, plan: appliedPlanRecord(selected) });
        }
        if (input.ambiguous === true)
          return Effect.flatMap(TeardownProvider, (selected) =>
            selected === appliedPlan?.provider && appliedPlan !== undefined
              ? Effect.succeed({ kind: "applied" as const, plan: appliedPlan })
              : Effect.fail(
                  new AppResolveError({
                    message: "Two providers claim this root",
                    reason: "ambiguous",
                    remediation: "Remove one of the conflicting providers or selector fields, then retry.",
                  }),
                ),
          );
        if (input.ownershipFailure !== undefined) return Effect.fail(input.ownershipFailure);
        if (
          appliedPlan !== undefined &&
          (appliedPlan.root === root || appliedPlan.identity?.appRoot === root)
        ) {
          return Effect.succeed({ kind: "applied", plan: appliedPlan } as const);
        }
        const groups = (input.orphans ?? []).filter(
          (group) =>
            group.services.some((service) => service.appRoot === root) ||
            group.volumes.some((volume) => volume.identity?.ownerRoot === root),
        );
        if (groups.length > 0) {
          return Effect.succeed({ kind: "orphans", groups } as const);
        }
        return Effect.succeed({ kind: "absent" } as const);
      },
    },
  });
  const layer = Layer.mergeAll(
    emptySnapshotsLayer,
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(
      PathsService,
      makeLandoPaths({
        userDataRoot: isolatedDataRoot,
        userCacheRoot: join(isolatedDataRoot, "cache"),
        userConfRoot: join(isolatedDataRoot, "conf"),
        systemPluginRoot: join(isolatedDataRoot, "sys"),
        env: {},
        platform: "linux",
      }),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.suspend(() => {
          desiredLoads.push("discover");
          return input.desiredPlan === undefined
            ? Effect.fail(invalidDesiredConfig)
            : Effect.succeed(
                literalTestLandofile({ name: input.desiredPlan.name, services: {} } satisfies LandofileShape),
              );
        }),
      }),
    ),
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: () =>
          input.desiredPlan === undefined
            ? Effect.die("desired planning must not run")
            : Effect.succeed(currentTestPlan(input.desiredPlan)),
      }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEventSchema)(event)) published.push(event);
          }),
        subscribe: () => Stream.die("not used"),
        subscribeQueue: Effect.die("not used"),
        waitFor: () => Effect.die("not used"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("not used"),
        query: () => Effect.succeed([]),
      }),
    ),
  );
  return {
    layer,
    mutationOrder,
    listFilters,
    destroyCalls,
    destroyTargets,
    removedVolumes,
    removalAttempts,
    desiredLoads,
    evidenceRoots,
    published,
    appliedPlan: () => appliedPlan,
    runtimePreparations: () => runtimePreparations,
  };
};

const orphanVolume = (root: string, store: string, scope = "app"): VolumeInfo => ({
  ref: { app: AppId.make("applied-teardown"), store },
  labels: {
    "dev.lando.app": "applied-teardown",
    "dev.lando.store": store,
    "dev.lando.scope": scope,
    ...(store === "cache" ? { "dev.lando.storage-kind": "cache" } : {}),
  },
  identity: {
    coordinationKey: `lando:applied-teardown:${store}`,
    nativeName: `applied-teardown_${store}`,
    generation: `generation-${store}`,
    ownerRoot: AbsolutePath.make(root),
    origin: "created",
  },
});

const orphanGroup = (input: {
  readonly root: string;
  readonly services?: ReadonlyArray<string>;
  readonly volumes?: ReadonlyArray<string>;
  readonly globalVolumes?: ReadonlyArray<string>;
  /** Observed services the provider could not address, so they carry no container id. */
  readonly withoutContainerId?: ReadonlyArray<string>;
}): AppliedOrphanGroup => ({
  providerId,
  appId: AppId.make("applied-teardown"),
  services: (input.services ?? []).map((name) => ({
    app: AppId.make("applied-teardown"),
    appRoot: AbsolutePath.make(input.root),
    service: ServiceName.make(name),
    providerId,
    status: "running" as const,
    publications: { status: "unknown" as const },
    ...((input.withoutContainerId ?? []).includes(name) ? {} : { containerId: `container-${name}` }),
  })),
  volumes: [
    ...(input.volumes ?? []).map((store) => orphanVolume(input.root, store)),
    ...(input.globalVolumes ?? []).map((store) => orphanVolume(input.root, store, "global")),
  ],
});

describe("applied-state teardown", () => {
  test("Landofile-backed handle stop uses orphan container evidence", async () => {
    await withTempRoot(async (root) => {
      const desired = planAt(root);
      const harness = makeLayer({
        desiredPlan: desired,
        orphans: [orphanGroup({ root, services: ["web"] })],
      });
      const result = await Effect.runPromise(
        stopAppForTarget(undefined, {
          ...targetFor(desired),
          landofile: literalTestLandofile({ name: desired.name, services: {} }),
        }).pipe(Effect.provide(harness.layer)),
      );
      expect(result).toMatchObject({ outcome: "stopped", servicesStopped: ["web"] });
      expect(harness.removalAttempts).toEqual([{ service: "web", containerId: "container-web" }]);
      expect(harness.destroyTargets).toEqual([]);
    });
  });

  test("Landofile-backed handle destroy preserves orphan evidence", async () => {
    await withTempRoot(async (root) => {
      const desired = planAt(root);
      const harness = makeLayer({
        desiredPlan: desired,
        orphans: [orphanGroup({ root, services: ["web"], volumes: ["data"] })],
      });
      const result = await Effect.runPromise(
        destroyAppForTarget(
          { volumes: true, yes: true },
          {
            ...targetFor(desired),
            landofile: literalTestLandofile({ name: desired.name, services: {} }),
          },
        ).pipe(Effect.provide(harness.layer)),
      );
      expect(result.servicesDestroyed).toEqual(["web"]);
      expect(harness.removedVolumes.map((volume) => volume.store)).toEqual(["data"]);
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test("destroy with an explicit provider resolves ambiguous applied state and retains volumes", async () => {
    await withTempRoot(async (root) => {
      const applied = planAt(root);
      const harness = makeLayer({ appliedPlan: applied, ambiguous: true });
      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ providerId: applied.provider })).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(result.outcome).toBe("destroyed");
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(applied)]);
      expect(harness.destroyTargets[0]?.volumes).toBe(false);
    });
  });
  test("ambiguous teardown recovery selects the root-hash ID for a non-ASCII app name (#3050)", async () => {
    await withTempRoot(async (root) => {
      await Bun.write(join(root, ".lando.yml"), "name: 日本語サイト\n");
      const current = {
        ...planAt(root),
        id: AppId.make(normalizeAppSlug("日本語サイト", AbsolutePath.make(root))),
        name: "日本語サイト",
        slug: normalizeAppSlug("日本語サイト", AbsolutePath.make(root)),
      };
      const old = { ...planAt(root), id: AppId.make("old-realization"), name: "old", slug: "old" };
      const harness = makeLayer({ appliedPlans: [old, current], desiredPlan: current, ambiguous: true });
      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );
      expect(result.outcome).toBe("destroyed");
      // Current realization recognized by its root-hash ID; old one reconciled too.
      expect(harness.destroyCalls.map((plan) => plan.id)).toEqual([old.id, current.id]);
    });
  });
  const corruptInventory = new ProviderUnavailableError({
    providerId: "docker",
    operation: "resource-ownership",
    message: "Other provider inventory is corrupt.",
    remediation: "Install or start the `docker` provider and confirm it can perform `resource-ownership`.",
  });

  test("explicit-target destroy preflights other-provider inventory before mutation", async () => {
    await withTempRoot(async (root) => {
      // Given
      const appliedPlan = planAt(root);
      const harness = makeLayer({ appliedPlan, ownershipFailure: corruptInventory });
      // When
      const result = await Effect.runPromise(
        destroyAppForTarget(undefined, targetFor(appliedPlan)).pipe(
          Effect.provide(harness.layer),
          Effect.result,
        ),
      );
      // Then
      expect(result).toMatchObject({ _tag: "Failure", failure: corruptInventory });
      expect(harness.mutationOrder).toEqual([]);
    });
  });

  test.each([false, true])(
    "applied stop needs no other-provider inventory (Landofile attached: %s)",
    async (attached) => {
      await withTempRoot(async (root) => {
        // Given stop removes nothing, so another provider's ownership records cannot matter
        const base = planAt(root);
        const appliedPlan = makeAppliedAppPlanFixture({
          ...appliedPlanRecord(base),
          services: { [web.name]: web },
          primaryService: base.primaryService,
        });
        const harness = makeLayer({ appliedPlan, ownershipFailure: corruptInventory });
        // When
        const result = await Effect.runPromise(
          stopAppForTarget(undefined, {
            phase: "applied",
            ...(attached
              ? { landofile: literalTestLandofile({ name: appliedPlan.name, services: {} }) }
              : {}),
            plan: appliedPlan,
            root: appliedPlan.root,
            app: { kind: "user", id: appliedPlan.id, root: appliedPlan.root },
          }).pipe(Effect.provide(harness.layer)),
        );
        // Then
        expect(result).toMatchObject({ outcome: "stopped", servicesStopped: ["web"] });
        expect(harness.mutationOrder).toEqual(["destroy"]);
      });
    },
  );
  test.each(["cwd", "root"] as const)(
    "%s destroy removes only same-app, same-root stray containers before the plan",
    async (mode) => {
      await withTempRoot(async (parent) => {
        const root = mode === "root" ? join(parent, "gone") : parent;
        const appliedPlan = { ...planAt(root), services: { [web.name]: web } };
        const observed = orphanGroup({
          root,
          services: ["stray", "web", "unobserved"],
          withoutContainerId: ["unobserved"],
        }).services;
        const harness = makeLayer({
          appliedPlan,
          observed: [
            ...observed,
            ...orphanGroup({ root: join(parent, "other"), services: ["other-root"] }).services,
            {
              app: AppId.make("other-app"),
              service: ServiceName.make("other-app"),
              appRoot: AbsolutePath.make(root),
              providerId,
              status: "running" as const,
              publications: { status: "unknown" },
              containerId: "foreign",
            },
          ],
        });
        await Effect.runPromise(
          (mode === "root" ? destroyAppAtRoot(root) : withResolvedCwd(root, destroyApp())).pipe(
            Effect.provide(harness.layer),
          ),
        );
        expect(harness.mutationOrder).toEqual(["remove:stray", "destroy"]);
        expect(harness.removalAttempts).toEqual([{ service: "stray", containerId: "container-stray" }]);
        expect(harness.listFilters).toEqual([{ app: appliedPlan.id, includeUnplanned: true }]);
      });
    },
  );

  test("destroy continues when stray inventory fails", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = planAt(root);
      const harness = makeLayer({
        appliedPlan,
        listFailure: new ProviderUnavailableError({
          providerId,
          operation: "list",
          message: "Cannot inventory containers.",
          remediation: "Install or start the selected runtime provider and confirm it can perform `list`.",
        }),
      });
      await Effect.runPromise(withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)));
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      expect(harness.removalAttempts).toEqual([]);
    });
  });

  test("destroy propagates stray removal failure before destroying the plan", async () => {
    await withTempRoot(async (root) => {
      const failure = new ProviderUnavailableError({
        providerId,
        operation: "removeObservedService",
        message: "Cannot remove stray container.",
        remediation:
          "Install or start the selected runtime provider and confirm it can perform `removeObservedService`.",
      });
      const harness = makeLayer({
        appliedPlan: planAt(root),
        observed: orphanGroup({ root, services: ["stray"] }).services,
        removalFailure: failure,
      });
      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer), Effect.result),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure });
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test("destroy skips stray inventory for the global app", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = { ...planAt(root), id: AppId.make("global") };
      const harness = makeLayer({ appliedPlan });
      await Effect.runPromise(withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)));
      expect(harness.listFilters).toEqual([]);
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });
  test.each([
    [
      "identity",
      (plan: AppPlan): AppPlan => {
        const { identity, ...rest } = plan;
        return rest;
      },
    ],
    [
      "canonical-root",
      (plan: AppPlan): AppPlan => ({
        ...plan,
        identity: { appRoot: AbsolutePath.make("/other/root"), ownerKey: "other" },
      }),
    ],
    [
      "provider",
      (plan: AppPlan): AppPlan => ({
        ...plan,
        provider: ProviderId.make("docker"),
      }),
    ],
    [
      "owner-key",
      (plan: AppPlan): AppPlan => ({
        ...plan,
        identity: { appRoot: plan.root, ownerKey: ownerKey("/somewhere/else") },
      }),
    ],
  ] as const)("destroy at a missing root rejects mismatched %s before mutation", async (detail, mutate) => {
    await withTempRoot(async (parent) => {
      const root = join(parent, "gone");
      const harness = makeLayer({ appliedPlan: mutate(planAt(root)) });
      const result = await Effect.runPromise(
        destroyAppAtRoot(root).pipe(Effect.provide(harness.layer), Effect.result),
      );
      if (result._tag !== "Failure") throw new TypeError("expected ownership refusal");
      expect(result.failure).toMatchObject({ _tag: "AppResolveError", reason: "mismatch", detail });
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test("destroy at root refuses an existing folder before provider access", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ appliedPlan: planAt(root) });
      const result = await Effect.runPromise(
        destroyAppAtRoot(root).pipe(Effect.provide(harness.layer), Effect.result),
      );
      if (result._tag !== "Failure") throw new TypeError("expected existing-root refusal");
      expect(result.failure).toMatchObject({
        _tag: "AppResolveError",
        reason: "mismatch",
        detail: "root-exists",
      });
      expect(harness.evidenceRoots).toEqual([]);
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test.each(["dangling-symlink", "non-directory-parent"] as const)(
    "destroy at root explains an unresolvable path under a %s before provider access",
    async (kind) => {
      await withTempRoot(async (parent) => {
        const broken = join(parent, "broken");
        if (kind === "dangling-symlink") await symlink(join(parent, "absent-target"), broken);
        else await Bun.write(broken, "not a folder");
        const root = join(broken, "gone");
        const harness = makeLayer({});
        const result = await Effect.runPromise(
          destroyAppAtRoot(root).pipe(Effect.provide(harness.layer), Effect.result),
        );
        if (result._tag !== "Failure") throw new TypeError("expected unresolvable-root refusal");
        expect(result.failure).toMatchObject({
          _tag: "AppResolveError",
          reason: "missing-root",
          detail: "unresolvable-root",
          message: `The app folder path ${root} cannot be resolved.`,
          remediation:
            kind === "dangling-symlink"
              ? `Part of ${root} is a symlink whose target no longer exists. Remove or fix that symlink, then run the same command again.`
              : `Check that you can read every folder in ${root}, then rerun.`,
        });
        expect(harness.evidenceRoots).toEqual([]);
        expect(harness.destroyCalls).toEqual([]);
      });
    },
  );

  test("destroy at a missing root uses its applied plan without loading the folder", async () => {
    await withTempRoot(async (parent) => {
      const root = join(parent, "gone");
      const appliedPlan = planAt(root);
      const harness = makeLayer({ appliedPlan });
      const result = await Effect.runPromise(destroyAppAtRoot(root).pipe(Effect.provide(harness.layer)));
      expect(result.outcome).toBe("destroyed");
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      expect(harness.desiredLoads).toEqual([]);
      expect(harness.evidenceRoots).toEqual([root, root]);
    });
  });

  test.each([
    { volumes: false, purgeCaches: false, removed: [] },
    { volumes: true, purgeCaches: false, removed: ["database"] },
    { volumes: false, purgeCaches: true, removed: ["cache"] },
    { volumes: true, purgeCaches: true, removed: ["database", "cache"] },
  ])(
    "destroy at a missing root honors orphan storage options %j",
    async ({
      volumes,
      purgeCaches,
      removed,
    }: {
      readonly volumes: boolean;
      readonly purgeCaches: boolean;
      readonly removed: ReadonlyArray<string>;
    }) => {
      await withTempRoot(async (parent) => {
        const root = join(parent, "gone");
        const harness = makeLayer({
          orphans: [orphanGroup({ root, services: ["web"], volumes: ["database", "cache"] })],
        });
        const result = await Effect.runPromise(
          destroyAppAtRoot(root, { volumes, purgeCaches }).pipe(Effect.provide(harness.layer)),
        );
        expect(result).toMatchObject({
          outcome: "destroyed",
          servicesDestroyed: ["web"],
          dataVolumesRemoved: removed.includes("database"),
          cacheVolumesRemoved: removed.includes("cache"),
        });
        expect(harness.removedVolumes.map((volume) => volume.store)).toEqual([...removed]);
        expect(harness.destroyCalls).toEqual([]);
      });
    },
  );

  test("destroy at an absent missing root returns unchanged without desired config", async () => {
    await withTempRoot(async (parent) => {
      const harness = makeLayer({});
      const result = await Effect.runPromise(
        destroyAppAtRoot(join(parent, "gone")).pipe(Effect.provide(harness.layer)),
      );
      expect(result).toEqual({
        app: "gone",
        outcome: "unchanged",
        servicesDestroyed: [],
        dataVolumesRemoved: false,
        cacheVolumesRemoved: false,
        snapshotsRemoved: 0,
        builtImages: { removed: 0, released: 0, inUse: [] },
      });
      expect(harness.destroyCalls).toEqual([]);
      expect(harness.desiredLoads).toEqual([]);
    });
  });

  test("destroy at a missing root removes orphan leftovers after the applied plan in one run", async () => {
    await withTempRoot(async (parent) => {
      const root = join(parent, "gone");
      const appliedPlan = planAt(root);
      const harness = makeLayer({
        appliedPlan,
        orphans: [orphanGroup({ root, services: ["leftover"], volumes: ["cache"] })],
      });
      const result = await Effect.runPromise(
        destroyAppAtRoot(root, { purgeCaches: true }).pipe(Effect.provide(harness.layer)),
      );
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      expect(harness.removalAttempts).toEqual([{ service: "leftover", containerId: "container-leftover" }]);
      expect(harness.removedVolumes).toEqual([{ store: "cache", generation: "generation-cache" }]);
      expect(result).toMatchObject({
        outcome: "destroyed",
        servicesDestroyed: ["leftover"],
        dataVolumesRemoved: false,
        cacheVolumesRemoved: true,
      });
      expect(harness.evidenceRoots).toEqual([root, root, root]);
    });
  });

  test("destroy --volumes at a missing root removes leftover data volumes through an exact provider", async () => {
    await withTempRoot(async (parent) => {
      // Given a missing root whose applied plan is gone and whose old data volume is still observed.
      const root = join(parent, "gone");
      const appliedPlan = planAt(root);
      const harness = makeLayer({
        appliedPlan,
        exactVolumeTeardown: true,
        orphans: [orphanGroup({ root, volumes: ["database", "cache"] })],
      });

      // When destroy removes volumes but does not purge caches.
      const result = await Effect.runPromise(
        destroyAppAtRoot(root, { volumes: true }).pipe(Effect.provide(harness.layer)),
      );

      // Then the leftover data volume goes, and the cache stays for the provider's own purge rules.
      expect(harness.removedVolumes).toEqual([{ store: "database", generation: "generation-database" }]);
      expect(result).toMatchObject({ outcome: "destroyed", dataVolumesRemoved: true });
    });
  });

  test("destroy at a missing root canonicalizes a symlinked parent before resolving evidence", async () => {
    await withTempRoot(async (parent) => {
      const alias = join(parent, "alias");
      await symlink(parent, alias);
      const root = join(parent, "gone");
      const appliedPlan = planAt(root);
      const harness = makeLayer({ appliedPlan });
      const result = await Effect.runPromise(
        destroyAppAtRoot(join(alias, "gone")).pipe(Effect.provide(harness.layer)),
      );
      expect(result.outcome).toBe("destroyed");
      expect(harness.evidenceRoots).toEqual([join(alias, "gone"), root, root]);
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });

  test("destroy at a missing root finds the recorded path after its parent became a symlink", async () => {
    await withTempRoot(async (parent) => {
      // Given an app recorded under projects/, which was later moved and replaced by a symlink.
      await mkdir(join(parent, "new-projects"));
      await symlink(join(parent, "new-projects"), join(parent, "projects"));
      const recorded = join(parent, "projects", "gone");
      const appliedPlan = planAt(recorded);
      const harness = makeLayer({ appliedPlan });

      // When the user passes the path doctor printed.
      const result = await Effect.runPromise(destroyAppAtRoot(recorded).pipe(Effect.provide(harness.layer)));

      // Then the recorded path wins over the symlink's current destination.
      expect(result.outcome).toBe("destroyed");
      expect(harness.evidenceRoots).toEqual([recorded, recorded]);
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });

  test("tears down from the last applied plan when desired config is invalid", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = planAt(root);
      const harness = makeLayer({ appliedPlan });

      const result = await Effect.runPromise(
        withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(result).toEqual({
        app: appliedPlan.name,
        outcome: "unchanged",
        runtimeState: "running",
        servicesStopped: [],
        containers: [],
        // This layer has no redactor, so the loader detail stays out of the reason.
        landofileEvents: { status: "skipped", reason: `the Landofile in ${root} could not be loaded` },
      });
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      expect(harness.appliedPlan()).toEqual(appliedPlanRecord(appliedPlan));
    });
  });

  test.each(appliedPlanMismatches)("rejects an applied plan whose %s differs", async (_case, mutate) => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ appliedPlan: mutate(planAt(root)) });

      const exit = await Effect.runPromiseExit(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(exit._tag).toBe("Failure");
      expect(harness.destroyCalls).toEqual([]);
      const failure = exit._tag === "Failure" ? exit.cause : undefined;
      expect(String(failure)).toContain(AppResolveError.name);
    });
  });

  test.each([["stop"], ["destroy"]] as const)(
    "%s revalidates a resolved target before provider mutation",
    async (operation) => {
      await withTempRoot(async (root) => {
        for (const [, mutate] of appliedPlanMismatches) {
          const plan = planAt(root);
          const harness = makeLayer({ appliedPlan: plan });
          const mismatched = mutate(plan);
          const exit =
            operation === "stop"
              ? await Effect.runPromiseExit(
                  stopAppForTarget(undefined, targetFor(mismatched)).pipe(Effect.provide(harness.layer)),
                )
              : await Effect.runPromiseExit(
                  destroyAppForTarget(undefined, targetFor(mismatched)).pipe(Effect.provide(harness.layer)),
                );

          expect(exit._tag).toBe("Failure");
          expect(harness.destroyCalls).toEqual([]);
          expect(String(exit)).toContain(AppResolveError.name);
        }
      });
    },
  );

  test("returns the same explicit idempotent result when no applied state or owned resources exist", async () => {
    await withTempRoot(async (root) => {
      const desiredPlan = planAt(root);
      const harness = makeLayer({ desiredPlan });

      const first = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );
      const second = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(first).toEqual({
        app: desiredPlan.name,
        outcome: "unchanged",
        servicesDestroyed: [],
        dataVolumesRemoved: false,
        cacheVolumesRemoved: false,
        snapshotsRemoved: 0,
        builtImages: { removed: 0, released: 0, inUse: [] },
      });
      expect(second).toEqual(first);
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test.each(["stop", "destroy"] as const)(
    "%s reports unchanged for a never-started app whose desired config never validates",
    async (operation) => {
      await withTempRoot(async (root) => {
        const harness = makeLayer({});
        const result =
          operation === "stop"
            ? await Effect.runPromise(withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)))
            : await Effect.runPromise(
                withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
              );

        expect(result.outcome).toBe("unchanged");
        expect(result.app).toBe(basename(root));
        expect(harness.destroyCalls).toEqual([]);
        expect(harness.destroyTargets).toEqual([]);
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s preserves the applied plan while loading desired config for authored events",
    async (operation) => {
      await withTempRoot(async (root) => {
        const appliedPlan = planAt(root);
        const harness = makeLayer({ appliedPlan, desiredPlan: planAt(root) });

        if (operation === "stop") {
          await Effect.runPromise(withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)));
        } else {
          await Effect.runPromise(withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)));
        }

        expect(harness.desiredLoads).toEqual(["discover"]);
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      });
    },
  );

  test("destroy removes owned volumes left behind without an applied plan", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ orphans: [orphanGroup({ root, volumes: ["database", "cache"] })] });

      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ volumes: true })).pipe(Effect.provide(harness.layer)),
      );

      expect(result).toEqual({
        app: "applied-teardown",
        outcome: "destroyed",
        servicesDestroyed: [],
        dataVolumesRemoved: true,
        cacheVolumesRemoved: false,
        snapshotsRemoved: 0,
        builtImages: { removed: 0, released: 0, inUse: [] },
      });
      expect(harness.removedVolumes).toEqual([{ store: "database", generation: "generation-database" }]);
    });
  });

  test("destroy leaves retained volumes alone when volume removal was not requested", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ orphans: [orphanGroup({ root, volumes: ["database"] })] });

      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(result.outcome).toBe("unchanged");
      expect(harness.removedVolumes).toEqual([]);
      expect(harness.destroyTargets).toEqual([]);
    });
  });

  test("stop never removes owned volumes left behind without an applied plan", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ orphans: [orphanGroup({ root, volumes: ["database"] })] });

      const result = await Effect.runPromise(
        withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(result.outcome).toBe("unchanged");
      expect(harness.removedVolumes).toEqual([]);
      expect(harness.destroyTargets).toEqual([]);
    });
  });

  test.each(["stop", "destroy"] as const)(
    "%s tears down orphaned services of the app root and reports them",
    async (operation) => {
      await withTempRoot(async (root) => {
        const harness = makeLayer({ orphans: [orphanGroup({ root, services: ["appserver", "database"] })] });

        if (operation === "stop") {
          const result = await Effect.runPromise(
            withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)),
          );
          expect(result.app).toBe("applied-teardown");
          expect(result.outcome).toBe("stopped");
          expect(result.servicesStopped).toEqual(["appserver", "database"]);
        } else {
          const result = await Effect.runPromise(
            withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
          );
          expect(result.app).toBe("applied-teardown");
          expect(result.outcome).toBe("destroyed");
          expect(result.servicesDestroyed).toEqual(["appserver", "database"]);
        }
        expect(harness.removalAttempts).toEqual([
          { service: "appserver", containerId: "container-appserver" },
          { service: "database", containerId: "container-database" },
        ]);
        expect(harness.destroyTargets).toEqual([]);
        expect(harness.desiredLoads).toEqual([]);
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s reports only the orphaned services whose container was removed",
    async (operation) => {
      await withTempRoot(async (root) => {
        const harness = makeLayer({
          orphans: [orphanGroup({ root, services: ["appserver", "database"] })],
          survivingServices: ["database"],
        });

        const result =
          operation === "stop"
            ? await Effect.runPromise(withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)))
            : await Effect.runPromise(
                withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
              );

        expect(
          operation === "stop"
            ? (result as { readonly servicesStopped: ReadonlyArray<string> }).servicesStopped
            : (result as { readonly servicesDestroyed: ReadonlyArray<string> }).servicesDestroyed,
        ).toEqual(["appserver"]);
        expect(harness.removalAttempts).toEqual([
          { service: "appserver", containerId: "container-appserver" },
          { service: "database", containerId: "container-database" },
        ]);
        expect(harness.destroyTargets).toEqual([]);
      });
    },
  );

  test("an orphaned service with no observed container is neither removed nor reported", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({
        orphans: [orphanGroup({ root, services: ["appserver"], withoutContainerId: ["appserver"] })],
      });

      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );

      expect(result.outcome).toBe("unchanged");
      expect(result.servicesDestroyed).toEqual([]);
      expect(harness.removalAttempts).toEqual([{ service: "appserver", containerId: undefined }]);
    });
  });

  test("CLI destroy routes orphaned retained sync through durable cleanup", async () => {
    await withTempRoot(async (root) => {
      const base = planAt(root);
      const retainedPlan = retainedPlanAt(root);
      const harness = makeLayer({
        desiredPlan: retainedPlan,
        orphans: [orphanGroup({ root, services: ["web"] })],
      });
      await Effect.runPromise(
        beginOrResumeAcceleratedStart(retainedPlan, { kind: "user", id: base.id, root: base.root }).pipe(
          Effect.flatMap((pending) =>
            pending.advance("record-sessions").pipe(Effect.andThen(pending.advance("record-apply-intent"))),
          ),
          Effect.provide(harness.layer),
        ),
      );
      const result = await Effect.runPromiseExit(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(harness.mutationOrder).toEqual([]);
      expect(harness.removalAttempts).toEqual([]);
      expect(harness.desiredLoads).toContain("discover");
    });
  });

  test("CLI destroy reads the root journal once across recorded orphan identities", async () => {
    await withTempRoot(async (root) => {
      const base = planAt(root);
      const retainedPlan = retainedPlanAt(root);
      const other = orphanGroup({ root, services: ["db"] });
      const otherId = AppId.make("aaa-other-app");
      const harness = makeLayer({
        desiredPlan: retainedPlan,
        orphans: [
          {
            ...other,
            appId: otherId,
            services: other.services.map((service) => ({ ...service, app: otherId })),
          },
          orphanGroup({ root, services: ["web"] }),
        ],
      });
      await Effect.runPromise(
        beginOrResumeAcceleratedStart(retainedPlan, { kind: "user", id: base.id, root: base.root }).pipe(
          Effect.flatMap((pending) =>
            pending.advance("record-sessions").pipe(Effect.andThen(pending.advance("record-apply-intent"))),
          ),
          Effect.provide(harness.layer),
        ),
      );
      const result = await Effect.runPromiseExit(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );
      // Both identities share the root's journal, so destroy takes the retained path once
      // and reaches session disposal instead of refusing an ambiguous match.
      expect(Exit.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).toContain("An accelerated mount has no matching file sync engine.");
      expect(harness.mutationOrder).toEqual([]);
      expect(harness.removalAttempts).toEqual([]);
      expect(harness.published.map((event) => event._tag)).not.toContain("pre-destroy");
    });
  });

  test("CLI destroy does not use the old ordinary applied plan for retained migration", async () => {
    await withTempRoot(async (root) => {
      const oldPlan = planAt(root);
      const retainedPlan = retainedPlanAt(root);
      const harness = makeLayer({ appliedPlan: oldPlan, desiredPlan: retainedPlan });
      await Effect.runPromise(
        beginOrResumeAcceleratedStart(retainedPlan, {
          kind: "user",
          id: oldPlan.id,
          root: oldPlan.root,
        }).pipe(
          Effect.flatMap((pending) =>
            pending.advance("record-sessions").pipe(Effect.andThen(pending.advance("record-apply-intent"))),
          ),
          Effect.provide(harness.layer),
        ),
      );
      const result = await Effect.runPromiseExit(
        withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(harness.destroyCalls).toEqual([]);
      expect(harness.desiredLoads).toContain("discover");
    });
  });

  test("destroy removes only cache orphan volumes when just caches are purged", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ orphans: [orphanGroup({ root, volumes: ["database", "cache"] })] });

      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ purgeCaches: true })).pipe(Effect.provide(harness.layer)),
      );

      expect(result.cacheVolumesRemoved).toBe(true);
      expect(result.dataVolumesRemoved).toBe(false);
      expect(harness.removedVolumes).toEqual([{ store: "cache", generation: "generation-cache" }]);
    });
  });

  test("destroy removes both orphan volume classes when volumes and caches are requested", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({ orphans: [orphanGroup({ root, volumes: ["database", "cache"] })] });

      await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ volumes: true, purgeCaches: true })).pipe(
          Effect.provide(harness.layer),
        ),
      );

      expect(harness.removedVolumes).toEqual([
        { store: "database", generation: "generation-database" },
        { store: "cache", generation: "generation-cache" },
      ]);
    });
  });

  test.each([
    { volumes: false, purgeCaches: false, removed: [] },
    { volumes: true, purgeCaches: false, removed: [] },
    { volumes: false, purgeCaches: true, removed: [{ store: "cache", generation: "generation-cache" }] },
    { volumes: true, purgeCaches: true, removed: [{ store: "cache", generation: "generation-cache" }] },
  ])("destroy selects global orphan volumes with %j", async ({ volumes, purgeCaches, removed }) => {
    await withTempRoot(async (root) => {
      // Given globally scoped cache and data volumes with no surviving applied plan.
      const harness = makeLayer({ orphans: [orphanGroup({ root, globalVolumes: ["cache", "shared"] })] });

      // When the requested volume classes are torn down.
      const result = await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ volumes, purgeCaches })).pipe(Effect.provide(harness.layer)),
      );

      // Then only an explicitly purged cache is removed; global data always survives.
      expect(harness.removedVolumes).toEqual([...removed]);
      expect(result.cacheVolumesRemoved).toBe(purgeCaches);
      expect(result.dataVolumesRemoved).toBe(false);
    });
  });

  test("destroy leaves a globally scoped orphan volume alone", async () => {
    await withTempRoot(async (root) => {
      const harness = makeLayer({
        orphans: [orphanGroup({ root, volumes: ["database"], globalVolumes: ["shared"] })],
      });

      await Effect.runPromise(
        withResolvedCwd(root, destroyApp({ volumes: true })).pipe(Effect.provide(harness.layer)),
      );

      expect(harness.removedVolumes).toEqual([{ store: "database", generation: "generation-database" }]);
    });
  });

  test.each(["stop", "destroy"] as const)(
    "%s returns unchanged for a valid never-started app without provider mutation",
    async (operation) => {
      await withTempRoot(async (root) => {
        const desiredPlan = planAt(root);
        const harness = makeLayer({ desiredPlan });

        const result =
          operation === "stop"
            ? await Effect.runPromise(withResolvedCwd(root, stopApp()).pipe(Effect.provide(harness.layer)))
            : await Effect.runPromise(
                withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)),
              );

        expect(result.outcome).toBe("unchanged");
        expect(harness.destroyCalls).toEqual([]);
      });
    },
  );

  test.each([
    ["unscoped", false],
    ["provider-scoped", true],
  ] as const)(
    "%s destroy with only leftover leaf certificates reports unchanged without provider calls",
    async (_label, scoped) => {
      await withTempRoot(async (root) => {
        // Given: a first start failed after certificate preparation, so only the leaf directory exists.
        const certsDir = makeLandoPaths({
          userDataRoot: isolatedDataRoot,
          userCacheRoot: join(isolatedDataRoot, "cache"),
          userConfRoot: join(isolatedDataRoot, "conf"),
          systemPluginRoot: join(isolatedDataRoot, "sys"),
          env: {},
          platform: "linux",
        }).certsDir;
        const ownerKey = appIdentityKey("owner", root);
        const ownerDir = serviceCertificatesOwnerDir(certsDir, ownerKey);
        const { certPath } = serviceCertificatePaths(certsDir, ownerKey, "web");
        await Bun.write(certPath, "certificate\n");
        const harness = makeLayer({});

        try {
          // When
          const result = await Effect.runPromise(
            withResolvedCwd(root, destroyApp(scoped ? { providerId } : {})).pipe(
              Effect.provide(harness.layer),
            ),
          );

          // Then: nothing is torn down, and only an unscoped destroy removes the leaf directory.
          expect(result.outcome).toBe("unchanged");
          expect(harness.mutationOrder).toEqual([]);
          expect(harness.listFilters).toEqual([]);
          expect(await Bun.file(certPath).exists()).toBe(scoped);
        } finally {
          await rm(ownerDir, { recursive: true, force: true });
        }
      });
    },
  );

  test("clears applied state only after destroy succeeds", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = planAt(root);
      const failure = new ProviderUnavailableError({
        providerId: "lando",
        operation: "destroy",
        message: "runtime unavailable",
        remediation: "Install or start the `lando` provider and confirm it can perform `destroy`.",
      });
      const harness = makeLayer({ appliedPlan, destroy: () => Effect.fail(failure) });

      await Effect.runPromiseExit(withResolvedCwd(root, destroyApp()).pipe(Effect.provide(harness.layer)));

      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      expect(harness.appliedPlan()).toEqual(appliedPlanRecord(appliedPlan));
    });
  });
});

import { expandBoundEnvironment } from "../_support/expand-bound-command.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { currentTestPlan } from "../current-plan.ts";

describe("Landofile events on applied-state teardown", () => {
  const recordingEngine = (executed: string[]) =>
    ToolingEngine.of({
      id: "recording",
      run: (invocation) =>
        Effect.sync(() => {
          const command = invocation.commands[0]?.[2]?.replace(/ "[$]@"$/u, "") ?? invocation.tool;
          executed.push(expandBoundEnvironment(command, invocation.env));
          return {
            tool: invocation.tool,
            service: invocation.service ?? "web",
            exitCode: 0,
            stdout: "",
            stderr: "",
          };
        }),
    });
  const eventRuntime = (executed: string[]) =>
    Layer.mergeAll(
      BunProcessRunner.layer,
      Layer.succeed(ToolingEngine, recordingEngine(executed)),
      testEnvironmentResolverLayerFor(makeRedactionService()),
    );
  type Notice =
    | readonly ["message.info", string]
    | readonly ["message.warn", string, string | undefined, Readonly<Record<string, string>> | undefined];

  /** Landofile-event notices only; the harness has no proxy, which destroy warns about separately. */
  const notices = (published: ReadonlyArray<LandoEvent>): ReadonlyArray<Notice> =>
    published.flatMap(
      (event): ReadonlyArray<Notice> =>
        (event._tag === "message.info" || event._tag === "message.warn") &&
        event.body.startsWith("Skipping Landofile events")
          ? event._tag === "message.warn"
            ? [[event._tag, event.body, event.code, event.context]]
            : [[event._tag, event.body]]
          : [],
    );
  const teardown = (
    operation: "stop" | "destroy",
  ): Effect.Effect<
    { readonly outcome?: string; readonly landofileEvents?: LandofileEventsOutcome },
    Effect.Error<ReturnType<typeof stopApp>> | Effect.Error<ReturnType<typeof destroyApp>>,
    Effect.Services<ReturnType<typeof stopApp>> | Effect.Services<ReturnType<typeof destroyApp>>
  > => (operation === "stop" ? stopApp() : destroyApp());
  const withWeb = (plan: ReturnType<typeof planAt>): AppPlan =>
    makeAppPlanFixture({
      ...plan,
      services: { [web.name]: makeServicePlanFixture({ ...web }) },
      primaryService: plan.primaryService,
    });

  test.each(["stop", "destroy"] as const)(
    "%s uses current parsed runtime sites without altering applied ownership",
    async (operation) => {
      const executed: string[] = [];
      await withTempRoot(async (root) => {
        const appliedPlan = withWeb(planAt(root));
        const desiredPlan = await compileAuthoredEventPlan(
          attachEffectiveTooling(appliedPlan, { cleanup: { cmd: "echo {{ vars.value }}" } }),
          {
            [`pre-${operation}`]: [
              { cmd: "echo {{ event._tag }}", for: ["one"] },
              { task: "cleanup", vars: { value: "{{{{ event._tag }}" } },
              { defer: "echo deferred-{{ item }}", for: ["a", "b"] },
            ],
          },
        );
        const harness = makeLayer({ appliedPlan, desiredPlan });
        await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
          ),
        );
        // Interpolated data binds as quoted shell words; the escaped caller var stays literal.
        expect(executed).toEqual([
          `echo 'pre-${operation}'`,
          "echo '{{ event._tag }}'",
          "echo deferred-'b'",
          "echo deferred-'a'",
        ]);
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
        expect(harness.destroyCalls[0]).not.toHaveProperty("events");
        expect(appliedPlan.extensions).not.toHaveProperty("@lando/core/invocation-authority");
      });
    },
  );

  test.each([
    ["stop", ["pre-init", "post-init", "pre-stop", "post-stop"]],
    ["destroy", ["pre-init", "post-init", "pre-destroy", "pre-stop", "post-stop", "post-destroy"]],
  ] as const)("%s runs the current Landofile's steps against the applied app", async (operation, events) => {
    await withTempRoot(async (root) => {
      // Given an applied plan read back without events and a Landofile that declares them
      const executed: string[] = [];
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(
        appliedPlan,
        Object.fromEntries(events.map((event) => [event, [`echo ${event}`]])),
      );
      const harness = makeLayer({ appliedPlan, desiredPlan });

      // When
      const result = await Effect.runPromise(
        withResolvedCwd(
          root,
          teardown(operation).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
        ),
      );

      // Then every Landofile step ran, in lifecycle order, and nothing was skipped
      expect(executed).toEqual(events.map((event) => `echo ${event}`));
      expect(result.landofileEvents).toEqual({ status: "ran" });
      expect(notices(harness.published)).toEqual([]);
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });

  test.each([
    ["stop", "post-stop"],
    ["destroy", "pre-destroy"],
  ] as const)(
    "%s locks a volume its ephemeral %s step mounts that the applied plan lacks, with its own",
    async (operation, event) => {
      await withTempRoot(async (root) => {
        // Given web mounts the data volume it was started with, and the Landofile has since added
        // a volume whose lock key sorts below it, mounted by an ephemeral step's service
        const volume = (store: string) => ({
          type: "volume" as const,
          store,
          target: PortablePath.make(`/${store}`),
          readOnly: false,
        });
        const withVolumes = (plan: ReturnType<typeof planAt>, stores: ReadonlyArray<string>): AppPlan =>
          makeAppPlanFixture({
            ...plan,
            stores: stores.map((name) => ({ name, scope: "app" as const, kind: "data" as const })),
            services: { [web.name]: makeServicePlanFixture({ ...web, mounts: stores.map(volume) }) },
            primaryService: plan.primaryService,
          });
        const appliedPlan = withVolumes(planAt(root), ["data"]);
        const desiredPlan = withProjectEvents(withVolumes(planAt(root), ["aaa", "data"]), {
          [event]: [{ cmd: "cleanup", service: String(web.name), ephemeral: true }],
        });
        const ephemeralRuns: string[][] = [];
        const harness = makeLayer({ appliedPlan, desiredPlan, ephemeralRuns });
        const runtime = Layer.mergeAll(
          eventRuntime([]),
          Layer.succeed(
            BuildOrchestrator,
            BuildOrchestrator.of({
              build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
              buildApp: () => Effect.void,
            }),
          ),
          Layer.succeed(HostMountPoints, HostMountPoints.of({ prepare: () => Effect.void })),
        );

        // When
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(Effect.provide(Layer.merge(runtime, harness.layer))),
          ),
        );

        // Then the one-off ran with both volumes already locked, rather than dying on lock order
        expect(result.landofileEvents).toEqual({ status: "ran" });
        expect(ephemeralRuns).toHaveLength(1);
        expect(ephemeralRuns[0]).toHaveLength(2);
        expect(ephemeralRuns[0]?.some((key) => key.includes("aaa"))).toBe(true);
        expect(ephemeralRuns[0]?.some((key) => key.includes("data"))).toBe(true);
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s runs a task: step whose tooling comes from the current Landofile, before the provider teardown",
    async (operation) => {
      await withTempRoot(async (root) => {
        // Given the applied record carries no tooling, while the current Landofile defines the task
        const executed: string[] = [];
        const appliedPlan = withWeb(planAt(root));
        const desiredPlan = attachEffectiveTooling(
          withProjectEvents(appliedPlan, { [`pre-${operation}`]: [{ task: "cleanup" }] }),
          { cleanup: { cmd: "echo teardown" } },
        );
        const harness = makeLayer({ appliedPlan, desiredPlan });

        // When
        await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
          ),
        );

        // Then
        expect(executed).toEqual(["echo teardown"]);
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s completes teardown and reports a failed post-step",
    async (operation) => {
      await withTempRoot(async (root) => {
        // Given
        const appliedPlan = withWeb(planAt(root));
        const event = `post-${operation}` as const;
        const desiredPlan = withProjectEvents(appliedPlan, {
          [event]: [{ service: ":host", cmd: "exit 7" }],
        });
        const harness = makeLayer({ appliedPlan, desiredPlan });
        const executed: string[] = [];
        const shell = Layer.succeed(ShellRunner, {
          exec: (command) =>
            Effect.suspend(() => {
              executed.push(command);
              return Effect.fail(
                new ShellExecError({
                  message: "Fixture command failed",
                  command,
                  exitCode: 7,
                  remediation: "Inspect the fixture command.",
                }),
              );
            }),
          run: () => Effect.die("Unexpected shell run"),
          runScript: () => Effect.die("Unexpected script"),
          interactive: () => Effect.die("Unexpected interactive shell"),
        });

        // When
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(
              Effect.provide(
                Layer.mergeAll(eventRuntime([]), harness.layer, shell, approvedToolingFixture(root)),
              ),
            ),
          ),
        );

        // Then
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
        expect(executed).toEqual(["exit 7"]);
        const outcome = result.landofileEvents;
        expect(outcome).toEqual({
          status: "failed",
          event,
          stepFailure: {
            _tag: "LandofileEventStepFailedError",
            message: expect.stringMatching(/\S/u),
            remediation: expect.stringMatching(/\S/u),
          },
        });
        expect(
          harness.published.filter(
            (notice) => notice._tag === "message.warn" && notice.code === "LANDO_EVENT_STEP_FAILED",
          ),
        ).toMatchObject([{ context: { event, error: "LandofileEventStepFailedError" } }]);
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s still tears down when the Landofile no longer loads, and says why its events were skipped",
    async (operation) => {
      await withTempRoot(async (root) => {
        // Given the applied plan but a Landofile the loader rejects
        const executed: string[] = [];
        const appliedPlan = withWeb(planAt(root));
        const harness = makeLayer({ appliedPlan });

        // When
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
          ),
        );

        // Then
        expect(result.outcome).toBe(operation === "stop" ? "stopped" : "destroyed");
        expect(executed).toEqual([]);
        const reason = `the Landofile in ${root} could not be loaded. invalid test fixture`;
        expect(notices(harness.published)).toEqual([
          [
            "message.warn",
            `Skipping Landofile events for applied-teardown: ${reason}.`,
            "LANDO_EVENTS_SKIPPED",
            { app: String(appliedPlan.id), reason },
          ],
        ]);
        expect(result.landofileEvents).toEqual({ status: "skipped", reason });
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      });
    },
  );

  // The step that never runs shows that nothing else in this Landofile is wrong.
  test.each([
    ["stop", true, "skipped"],
    ["destroy", true, "skipped"],
    ["stop", false, "ran"],
    ["destroy", false, "ran"],
  ] as const)(
    "%s still tears down when the current Landofile has a host step Lando refuses (it can run: %s)",
    async (operation, runs, status) => {
      await withTempRoot(async (root) => {
        // Given an applied app whose Landofile now lets the event into a host command
        await Bun.write(
          join(root, ".lando.yml"),
          `name: applied-teardown
services: {}
events:
  pre-${operation}:
    - cmd: "echo {{ event.app.root }}"
      service: ":host"
      if: ${runs}
      dir: "{{ event.app.root }}"
`,
        );
        const executed: string[] = [];
        const appliedPlan = withWeb(planAt(root));
        const harness = makeLayer({ appliedPlan });
        const current = Layer.mergeAll(
          Planner.layer.pipe(Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, harness.layer))),
          LandofileLive.layerDefault.pipe(Layer.provide(harness.layer)),
        );
        // When
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(
              Effect.provide(Layer.mergeAll(eventRuntime(executed), harness.layer, current)),
            ),
          ),
        );
        // Then
        expect(result.outcome).toBe(operation === "stop" ? "stopped" : "destroyed");
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
        expect(executed).toEqual([]);
        expect(result.landofileEvents).toEqual(
          status === "ran"
            ? { status }
            : {
                status,
                reason: `the Landofile in ${root} could not be loaded. events.pre-${operation}[0].cmd: This step runs on your computer, so \`cmd\` can't use \`event.app.root\`: the value could change after you approve the step (and 1 more)`,
              },
        );
      });
    },
  );

  test.each(["stop", "destroy"] as const)(
    "%s uses applied state when both Landofile forms exist",
    async (operation) => {
      await withTempRoot(async (root) => {
        // Given
        await Bun.write(join(root, ".lando.ts"), 'export default { name: "conflict" };\n');
        const appliedPlan = withWeb(planAt(root));
        const harness = makeLayer({ appliedPlan });
        // When
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            teardown(operation).pipe(Effect.provide(Layer.merge(eventRuntime([]), harness.layer))),
          ),
        );
        // Then
        expect(result.outcome).toBe(operation === "stop" ? "stopped" : "destroyed");
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
        expect(result.landofileEvents).toEqual({
          status: "skipped",
          reason: expect.stringContaining(`Both ${join(root, ".lando.yml")} and ${join(root, ".lando.ts")}`),
        });
      });
    },
  );

  const interaction = (answer: boolean, interactive = true) =>
    Layer.succeed(
      InteractionService,
      InteractionService.of({
        id: "test",
        isInteractive: Effect.succeed(interactive),
        prompt: () => Effect.die("not used"),
        promptAll: () => Effect.die("not used"),
        confirm: () => Effect.succeed(answer),
        select: () => Effect.die("not used"),
        secret: () => Effect.die("not used"),
      }),
    );

  describe("destroy that removes data while a present Landofile cannot source its hooks", () => {
    const run = (
      root: string,
      options: { readonly volumes?: boolean; readonly yes?: boolean },
      extra: Layer.Layer<InteractionService> | Layer.Layer<never> = Layer.empty,
    ) => {
      const appliedPlan = withWeb(planAt(root));
      const harness = makeLayer({ appliedPlan });
      return {
        harness,
        exit: Effect.runPromiseExit(
          withResolvedCwd(
            root,
            destroyApp(options).pipe(Effect.provide(Layer.mergeAll(eventRuntime([]), harness.layer, extra))),
          ),
        ),
      };
    };

    test("fails closed without --yes when nothing can confirm", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, { volumes: true });
        const outcome = await exit;
        expect(Exit.isFailure(outcome)).toBe(true);
        if (Exit.isFailure(outcome)) {
          const error = Cause.squash(outcome.cause);
          expect(error).toBeInstanceOf(LandofileEventsSkippedError);
          expect((error as LandofileEventsSkippedError).reason).toContain("could not be loaded");
        }
        expect(harness.destroyCalls).toEqual([]);
      });
    });

    test("fails when an interactive session declines", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, { volumes: true }, interaction(false));
        const outcome = await exit;
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(harness.destroyCalls).toEqual([]);
      });
    });

    test("proceeds when an interactive session confirms", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, { volumes: true }, interaction(true));
        const outcome = await exit;
        expect(Exit.isSuccess(outcome)).toBe(true);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });

    test("proceeds with --yes and still reports the skip", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, { volumes: true, yes: true });
        const outcome = await exit;
        expect(Exit.isSuccess(outcome)).toBe(true);
        if (Exit.isSuccess(outcome)) expect(outcome.value.landofileEvents?.status).toBe("skipped");
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });

    test("does not gate a destroy that keeps data", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, {});
        expect(Exit.isSuccess(await exit)).toBe(true);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });
  });

  test("destroy publishes the typed stop events between its own", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const harness = makeLayer({ appliedPlan, desiredPlan: withProjectEvents(appliedPlan, {}) });
      await Effect.runPromise(
        withResolvedCwd(
          root,
          destroyApp().pipe(Effect.provide(Layer.merge(eventRuntime([]), harness.layer))),
        ),
      );
      expect(
        harness.published
          .map((event) => event._tag)
          .filter((tag) => ["pre-destroy", "pre-stop", "post-stop", "post-destroy"].includes(tag)),
      ).toEqual(["pre-destroy", "pre-stop", "post-stop", "post-destroy"]);
    });
  });

  test("destroy reports a failed post-stop step and still completes", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "post-stop": [{ cmd: "cleanup", service: String(web.name) }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan });
      const failing = ToolingEngine.of({
        id: "failing",
        run: (invocation) =>
          Effect.succeed({
            tool: invocation.tool,
            service: invocation.service ?? "web",
            exitCode: 3,
            stdout: "",
            stderr: "",
          }),
      });
      const result = await Effect.runPromise(
        withResolvedCwd(
          root,
          destroyApp().pipe(
            Effect.provide(
              Layer.mergeAll(
                BunProcessRunner.layer,
                Layer.succeed(ToolingEngine, failing),
                testEnvironmentResolverLayerFor(makeRedactionService()),
                harness.layer,
              ),
            ),
          ),
        ),
      );
      expect(result.outcome).toBe("destroyed");
      expect(result.landofileEvents).toMatchObject({ status: "failed", event: "post-stop" });
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });

  test("destroy reports failed post-stop and post-destroy steps together", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "post-stop": [{ cmd: "cleanup", service: String(web.name) }],
        "post-destroy": [{ cmd: "notify", service: String(web.name) }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan });
      const failing = ToolingEngine.of({
        id: "failing",
        run: (invocation) =>
          Effect.succeed({
            tool: invocation.tool,
            service: invocation.service ?? "web",
            exitCode: 3,
            stdout: "",
            stderr: "",
          }),
      });
      const result = await Effect.runPromise(
        withResolvedCwd(
          root,
          destroyApp().pipe(
            Effect.provide(
              Layer.mergeAll(
                BunProcessRunner.layer,
                Layer.succeed(ToolingEngine, failing),
                testEnvironmentResolverLayerFor(makeRedactionService()),
                harness.layer,
              ),
            ),
          ),
        ),
      );
      expect(result.outcome).toBe("destroyed");
      expect(result.landofileEvents).toMatchObject({
        status: "failed",
        event: "post-stop",
        stepFailure: { _tag: "LandofileEventStepFailedError" },
        additionalFailures: [
          { event: "post-destroy", stepFailure: { _tag: "LandofileEventStepFailedError" } },
        ],
      });
      expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
    });
  });

  test("a failed pre-stop step fails destroy before anything is torn down", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "pre-stop": [{ cmd: "backup", service: String(web.name) }],
        "post-stop": [{ cmd: "after-stop", service: ":host" }],
        "post-destroy": [{ cmd: "after-destroy", service: ":host" }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "running" });
      const executed: string[] = [];
      const failing = ToolingEngine.of({
        id: "failing",
        run: (invocation) =>
          Effect.sync(() => {
            executed.push(invocation.tool);
            return {
              tool: invocation.tool,
              service: invocation.service ?? "web",
              exitCode: 3,
              stdout: "",
              stderr: "",
            };
          }),
      });
      const outcome = await Effect.runPromiseExit(
        withResolvedCwd(
          root,
          destroyApp({ volumes: true, yes: true }).pipe(
            Effect.provide(
              Layer.mergeAll(
                BunProcessRunner.layer,
                Layer.succeed(ToolingEngine, failing),
                testEnvironmentResolverLayerFor(makeRedactionService()),
                harness.layer,
              ),
            ),
          ),
        ),
      );
      expect(Exit.isFailure(outcome)).toBe(true);
      if (Exit.isFailure(outcome))
        expect(Cause.squash(outcome.cause)).toMatchObject({
          _tag: "LandofileEventStepFailedError",
          event: "pre-stop",
        });
      expect(executed).toEqual(["pre-stop"]);
      expect(harness.destroyCalls).toEqual([]);
      const tags = harness.published.map((event) => event._tag);
      expect(tags).toContain("pre-stop");
      expect(tags).not.toContain("post-stop");
      expect(tags).not.toContain("post-destroy");
    });
  });

  test.each([
    ["an already stopped app", false],
    ["an idle runtime", true],
  ] as const)(
    "destroy -y of %s skips container stop steps with a warning and completes",
    async (_, idleRuntime) => {
      await withTempRoot(async (root) => {
        const executed: string[] = [];
        const appliedPlan = withWeb(planAt(root));
        const desiredPlan = withProjectEvents(appliedPlan, {
          "pre-destroy": [{ cmd: "backup", service: String(web.name) }],
          "pre-stop": [{ cmd: "flush", service: String(web.name) }],
        });
        const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "exited", idleRuntime });
        const result = await Effect.runPromise(
          withResolvedCwd(
            root,
            destroyApp({ volumes: true, yes: true }).pipe(
              Effect.provide(Layer.merge(eventRuntime(executed), harness.layer)),
            ),
          ),
        );
        expect(result.outcome).toBe("destroyed");
        expect(executed).toEqual([]);
        expect(
          harness.published.flatMap((event) =>
            event._tag === "message.warn" && event.code === "LANDO_EVENT_STEP_SKIPPED"
              ? [event.context?.event]
              : [],
          ),
        ).toEqual(["pre-destroy", "pre-stop"]);
        expect(harness.runtimePreparations()).toBe(idleRuntime ? 1 : 0);
        expect(harness.destroyCalls).toEqual([appliedPlanRecord(appliedPlan)]);
      });
    },
  );

  test("destroy --volumes asks before skipping a pre-stop step whose service is down", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "pre-stop": [{ cmd: "backup", service: String(web.name) }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "exited" });
      const outcome = await Effect.runPromiseExit(
        withResolvedCwd(
          root,
          destroyApp({ volumes: true }).pipe(Effect.provide(Layer.merge(eventRuntime([]), harness.layer))),
        ),
      );
      expect(Exit.isFailure(outcome)).toBe(true);
      if (Exit.isFailure(outcome))
        expect((Cause.squash(outcome.cause) as LandofileEventsSkippedError).reason).toBe(
          `events.pre-stop[0] needs service ${web.name}, which is not running`,
        );
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test("destroy --volumes names a pre-destroy step's missing service without suggesting a start", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "pre-destroy": [{ cmd: "backup", service: "nosuch" }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "running" });
      const outcome = await Effect.runPromiseExit(
        withResolvedCwd(
          root,
          destroyApp({ volumes: true }).pipe(Effect.provide(Layer.merge(eventRuntime([]), harness.layer))),
        ),
      );
      expect(Exit.isFailure(outcome)).toBe(true);
      if (Exit.isFailure(outcome))
        expect(Cause.squash(outcome.cause)).toMatchObject({
          _tag: "LandofileEventsSkippedError",
          reason: "events.pre-destroy[0] needs service nosuch, but this app has no such service",
          remediation: `Change events.pre-destroy[0].service to one of: ${web.name}. Or rerun with --yes to remove the data without them.`,
        });
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  test("destroy --volumes resolves a templated service before asking about a skipped step", async () => {
    await withTempRoot(async (root) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = await compileAuthoredEventPlan(appliedPlan, {
        "pre-destroy": [
          { cmd: "backup", service: `{{ event.app.kind == "user" ? "${web.name}" : "other" }}` },
        ],
        "pre-stop": [{ cmd: "flush", service: "{{ event.scope }}", ephemeral: true }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "running" });
      const outcome = await Effect.runPromiseExit(
        withResolvedCwd(
          root,
          destroyApp({ volumes: true }).pipe(Effect.provide(Layer.merge(eventRuntime([]), harness.layer))),
        ),
      );
      expect(Exit.isFailure(outcome)).toBe(true);
      if (Exit.isFailure(outcome))
        expect(Cause.squash(outcome.cause)).toMatchObject({
          _tag: "LandofileEventsSkippedError",
          reason: "events.pre-stop[0] needs service app, but this app has no such service",
        });
      expect(harness.destroyCalls).toEqual([]);
    });
  });

  describe("destroy --volumes with a pre-stop step whose service cannot be resolved", () => {
    const destroy = async (root: string, yes: boolean) => {
      const executed: string[] = [];
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = await compileAuthoredEventPlan(appliedPlan, {
        "pre-stop": [
          { cmd: "bad", service: "{{ event.nope }}" },
          { cmd: "backup", service: String(web.name) },
        ],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "running" });
      const exit = await Effect.runPromiseExit(
        withResolvedCwd(
          root,
          destroyApp({ volumes: true, yes }).pipe(
            Effect.provide(Layer.merge(eventRuntime(executed), harness.layer)),
          ),
        ),
      );
      return { executed, exit, harness };
    };

    test("asks first and changes nothing", async () => {
      await withTempRoot(async (root) => {
        const { executed, exit, harness } = await destroy(root, false);
        expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
          _tag: "LandofileEventsSkippedError",
          reason: "Lando can't use the `service` of events.pre-stop[0]: event.nope is not available",
          remediation: `Change events.pre-stop[0].service to one of: ${web.name}, ":host", or to an expression Lando can resolve when pre-stop runs. Or rerun with --yes to remove the data without them.`,
        });
        expect(executed).toEqual([]);
        expect(harness.destroyCalls).toEqual([]);
      });
    });

    test("redacts the reason it asks with", async () => {
      await withTempRoot(async (root) => {
        const base = withWeb(planAt(root));
        const secret = { ...web, environment: { DB_PASSWORD: "hunter2secret" } };
        const appliedPlan = { ...base, services: { [web.name]: secret } };
        const desiredPlan = await compileAuthoredEventPlan(appliedPlan, {
          "pre-stop": [{ cmd: "backup", service: "{{ event.hunter2secret }}" }],
        });
        const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus: "running" });
        const error = await Effect.runPromise(
          withResolvedCwd(root, destroyApp({ volumes: true })).pipe(
            Effect.provide(Layer.merge(eventRuntime([]), harness.layer)),
            Effect.flip,
          ),
        );
        expect(error).toMatchObject({
          _tag: "LandofileEventsSkippedError",
          reason: expect.stringContaining("Lando can't use the `service` of events.pre-stop[0]"),
        });
        expect(JSON.stringify(error)).not.toContain("hunter2secret");
      });
    });

    test("skips only that step under --yes", async () => {
      await withTempRoot(async (root) => {
        const { executed, exit, harness } = await destroy(root, true);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(executed).toEqual(["backup"]);
        expect(
          harness.published.flatMap((event) =>
            event._tag === "message.warn" && event.code === "LANDO_EVENT_STEP_SKIPPED" ? [event.context] : [],
          ),
        ).toMatchObject([{ event: "pre-stop", index: "0", status: "unresolved-service" }]);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });
  });

  describe("destroy that removes data while a pre-destroy step's service is down", () => {
    const run = (
      root: string,
      options: { readonly volumes?: boolean; readonly yes?: boolean },
      inspectStatus: "running" | "exited",
      executed: string[] = [],
    ) => {
      const appliedPlan = withWeb(planAt(root));
      const desiredPlan = withProjectEvents(appliedPlan, {
        "pre-destroy": [{ cmd: "backup", service: String(web.name) }],
      });
      const harness = makeLayer({ appliedPlan, desiredPlan, inspectStatus });
      return {
        harness,
        exit: Effect.runPromiseExit(
          withResolvedCwd(
            root,
            destroyApp(options).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
          ),
        ),
      };
    };

    test("fails closed without --yes and names the step and service", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, { volumes: true }, "exited");
        const outcome = await exit;
        expect(Exit.isFailure(outcome)).toBe(true);
        if (Exit.isFailure(outcome)) {
          const error = Cause.squash(outcome.cause);
          expect(error).toBeInstanceOf(LandofileEventsSkippedError);
          expect((error as LandofileEventsSkippedError).reason).toBe(
            `events.pre-destroy[0] needs service ${web.name}, which is not running`,
          );
          expect((error as LandofileEventsSkippedError).remediation).toContain("lando start");
        }
        expect(harness.destroyCalls).toEqual([]);
      });
    });

    test("skips the step with a warning under --yes", async () => {
      await withTempRoot(async (root) => {
        const executed: string[] = [];
        const { harness, exit } = run(root, { volumes: true, yes: true }, "exited", executed);
        expect(Exit.isSuccess(await exit)).toBe(true);
        expect(executed).toEqual([]);
        expect(
          harness.published.filter(
            (event) => event._tag === "message.warn" && event.code === "LANDO_EVENT_STEP_SKIPPED",
          ),
        ).toHaveLength(1);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });

    test("runs the step and does not ask when the service is running", async () => {
      await withTempRoot(async (root) => {
        const executed: string[] = [];
        const { harness, exit } = run(root, { volumes: true }, "running", executed);
        expect(Exit.isSuccess(await exit)).toBe(true);
        expect(executed).toEqual(["backup"]);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });

    test("does not gate a destroy that keeps data", async () => {
      await withTempRoot(async (root) => {
        const { harness, exit } = run(root, {}, "exited");
        expect(Exit.isSuccess(await exit)).toBe(true);
        expect(harness.destroyCalls).toHaveLength(1);
      });
    });
  });

  test("destroy at a missing root skips Landofile events with a notice", async () => {
    await withTempRoot(async (parent) => {
      // Given
      const root = join(parent, "gone");
      const executed: string[] = [];
      const appliedPlan = withWeb(planAt(root));
      const harness = makeLayer({ appliedPlan });

      // When
      const result = await Effect.runPromise(
        destroyAppAtRoot(root).pipe(Effect.provide(Layer.merge(eventRuntime(executed), harness.layer))),
      );

      // Then
      expect(result.outcome).toBe("destroyed");
      expect(executed).toEqual([]);
      expect(notices(harness.published)).toEqual([
        ["message.info", `Skipping Landofile events for applied-teardown: no Landofile in ${root}.`],
      ]);
    });
  });
});
