import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import { makeLandoPaths } from "@lando/paths";
import { mergeFailure } from "@lando/sdk/command-result";
import { ExecutionPolicyError, GlobalAppError, ServiceStartError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  DEBUGGER_HOST_ALIAS,
  GlobalConfig,
  HOST_GATEWAY_TARGET,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  type ApplyOptions,
  ConfigService,
  EnvironmentValueResolver,
  GlobalAppService,
  PathsService,
  PluginRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, DateTime, Effect, Exit, Layer, Schema } from "effect";
import { withGlobalMutation } from "../../src/global-app/placement.ts";
import {
  readGlobalConsumerReservations,
  withGlobalConsumerReservation,
} from "../../src/operations/global-consumer-lease.ts";
import {
  applyGlobalServiceGroups as applyGlobalServiceGroupsEffect,
  globalServiceGroupError,
} from "../../src/operations/global-service-groups.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as EventServiceLayer from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

const directory = mkdtempSync(join(tmpdir(), "lando-global-groups-"));
const root = AbsolutePath.make(join(directory, "global"));
mkdirSync(root);
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const leaseLayer = Layer.mergeAll(
  EventServiceLayer.layer,
  makeTestStateStore().layer,
  testEnvironmentResolverLayer,
  BunFileSystem.layer,
  PrivateFileAccessService.layer,
  Layer.succeed(
    PathsService,
    makeLandoPaths({
      userDataRoot: directory,
      userConfRoot: join(directory, "conf"),
      userCacheRoot: join(directory, "cache"),
      systemPluginRoot: join(directory, "plugins"),
      env: {},
      platform: "linux",
    }),
  ),
  Layer.succeed(
    PluginRegistry,
    PluginRegistry.of({
      list: Effect.succeed([]),
      load: () => Effect.die("unused"),
      loadServiceType: () => Effect.die("unused"),
      loadServiceFeature: () => Effect.die("unused"),
      loadAppFeature: () => Effect.die("unused"),
    }),
  ),
  Layer.succeed(
    GlobalAppService,
    GlobalAppService.of({
      id: "global",
      providerId: Effect.succeed(ProviderId.make("lando")),
      root: Effect.succeed(root),
      paths: Effect.succeed({
        root,
        distLandofile: AbsolutePath.make(join(root, ".lando.dist.yml")),
        userLandofile: AbsolutePath.make(join(root, ".lando.yml")),
      }),
      ensureRoot: Effect.void,
      ensureUserLandofile: Effect.die("unused"),
      ensureRunning: () => Effect.die("unused"),
      regenerateDist: () => Effect.die("unused"),
    }),
  ),
);
const applyGlobalServiceGroups = <E, R, AdmissionE = never, AdmissionR = never>(
  plan: AppPlan,
  apply: Omit<
    Parameters<typeof applyGlobalServiceGroupsEffect<E, R, AdmissionE, AdmissionR>>[1],
    "provider"
  > & {
    readonly provider: RuntimeProviderShape;
  },
  build: Parameters<typeof applyGlobalServiceGroupsEffect<E, R, AdmissionE, AdmissionR>>[2],
  stateStore = makeTestStateStore().service,
) =>
  withGlobalMutation(
    Effect.gen(function* () {
      const provider = yield* prepareProvider(apply.provider);
      return yield* applyGlobalServiceGroupsEffect(plan, { ...apply, provider }, build);
    }),
  ).pipe(Effect.provideService(StateStore, stateStore), Effect.provide(leaseLayer));

const globalPlan: AppPlan = makeAppPlanFixture({
  id: AppId.make("global"),
  name: "global",
  slug: "global",
  root,
  provider: ProviderId.make("lando"),
  services: {},
  metadata: { resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00Z"), source: "test", runtime: 4 },
});

const service = (name: string, dependencies: ReadonlyArray<string> = []): ServicePlan =>
  makeServicePlanFixture({
    type: "test",
    provider: globalPlan.provider,
    metadata: globalPlan.metadata,
    name: ServiceName.make(name),
    artifact: { kind: "ref", ref: `unbuilt:${name}` },
    dependsOn: dependencies.map((name) => ({
      service: ServiceName.make(name),
      condition: "service_started",
      required: true,
    })),
  });
const planWith = (services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeAppPlanFixture({
    ...globalPlan,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    primaryService: globalPlan.primaryService,
  });
const build = (plan: AppPlan) =>
  Effect.succeed({
    plan: {
      ...plan,
      services: Object.fromEntries(
        Object.values(plan.services).map((service) => [
          service.name,
          { ...service, artifact: { kind: "ref" as const, ref: `built:${service.name}` } },
        ]),
      ),
    },
    artifacts: new Map(),
  });

test.each([
  ["absent", "mail"],
  ["running", "mail"],
  ["running", "search"],
] as const)(
  "a global apply settles an interrupted restore before its create (container %s of %s)",
  async (initial, user) => {
    const store = { name: "mail-data", scope: "app" as const, kind: "data" as const };
    const mail = {
      ...service("mail"),
      mounts: [
        {
          type: "volume" as const,
          store: store.name,
          target: PortablePath.make("/var/lib/mail"),
          readOnly: false,
        },
      ],
    };
    // Both share the volume, and each is applied in a group of its own.
    const search = { ...service("search"), mounts: mail.mounts };
    const plan = { ...planWith([mail, search]), stores: [store] };
    let status: "absent" | "running" | "exited" = initial;
    const row = (name: ServiceName) => ({
      app: globalPlan.id,
      appRoot: globalPlan.root,
      service: name,
      providerId: globalPlan.provider,
      status: name === user ? status : ("absent" as const),
      ...(name === user && status !== "absent" ? { containerId: `${user}-id` } : {}),
      publications: { status: "missing" as const },
    });
    const state = makeTestStateStore().service;
    const key = "global:mail-data";
    const location = { coordinationKey: key, nativeName: store.name };
    const steps: string[] = [];
    await Effect.runPromise(recordInterruptedPublication(state, { key, nativeName: store.name }));
    await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          services: [mail, search],
          options: { reconcile: false },
          provider: {
            ...TestRuntimeProvider,
            capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
            pullArtifact: ({ ref }) =>
              Effect.succeed({
                ref,
                providerId: globalPlan.provider,
                digest: ref.slice(ref.indexOf("@") + 1),
              }),
            locateVolume: () => Effect.succeed({ ...location, presence: "present" }),
            volumeHolders: () =>
              Effect.sync(() =>
                status === "running" ? [{ id: `${user}-id`, name: `global-${user}-1` }] : [],
              ),
            inspect: (target) => Effect.sync(() => row(target.service)),
            list: () => Effect.sync(() => [row(ServiceName.make(user))]),
            bringDownObserved: ({ service: stopped }) =>
              Effect.sync(() => {
                status = "exited";
                steps.push(`stop ${stopped}`);
                return { service: stopped, containerId: `${stopped}-id`, action: "stopped" as const };
              }),
            run: () =>
              Effect.sync(() => {
                steps.push("finish");
                return { exitCode: 0, stdout: "lando-volume-reconcile:finished-swap\n", stderr: "" };
              }),
            apply: () =>
              Effect.sync(() => {
                steps.push("apply");
                return { changed: true };
              }),
          },
        },
        build,
        state,
      ),
    );
    const record = await Effect.runPromise(readVolumePublication(state, key));
    expect(steps).toEqual([...(initial === "running" ? [`stop ${user}`] : []), "finish", "apply", "apply"]);
    expect(record).toBeNull();
  },
);

test("a recreated global data volume warns against the unfiltered record", async () => {
  const mount = {
    type: "volume" as const,
    store: "mail-data",
    target: PortablePath.make("/var/lib/mail"),
    origin: "service" as const,
    readOnly: false,
  };
  const mail = { ...service("mail"), mounts: [mount] };
  const stores = [{ name: "mail-data", scope: "app" as const, kind: "data" as const }];
  const plan = { ...planWith([mail]), stores };
  // A stopped or missing container keeps the service out of the observation-filtered record.
  const recordedPlan = planWith([]);
  const volumeBaseline = {
    ...planWith([mail]),
    identity: { appRoot: root, ownerKey: "owner" },
    stores,
  };
  const warnings = makeCommandWarnings();

  await Effect.runPromise(
    applyGlobalServiceGroups(
      plan,
      {
        services: [mail],
        recordedPlan,
        volumeBaseline,
        options: { reconcile: false },
        provider: {
          ...TestRuntimeProvider,
          apply: () =>
            Effect.succeed({
              changed: true,
              createdVolumes: [{ nativeName: "mail-data", generation: "second", ownerRoot: root }],
            }),
        },
      },
      build,
    ).pipe(Effect.provideService(CommandWarnings, CommandWarnings.of(warnings))),
  );

  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    {
      code: "LANDO_DATA_VOLUME_RECREATED",
      context: { service: "mail", volume: "mail-data" },
    },
  ]);
});

test.each([false, true])(
  "bound sibling removals require a successful group build (failure: %s)",
  async (failBuild) => {
    const services = [service("selected"), service("joined")];
    const plan = planWith(services);
    const recorded = planWith([service("joined")]);
    const removed = {
      app: plan.id,
      appRoot: root,
      providerId: plan.provider,
      service: ServiceName.make("idle"),
      containerId: "idle-container",
      status: "exited" as const,
      publications: { status: "unknown" as const },
    };
    const timeline: string[] = [];
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          services,
          recordedPlan: recorded,
          options: { reconcile: false },
          bindings: [["selected", "joined", "idle"]],
          exclusive: ["joined"],
          removals: [{ observation: removed, binding: ["idle", "selected"] }],
          provider: {
            ...TestRuntimeProvider,
            bringDownObserved: (observation) =>
              Effect.sync(() => {
                expect(observation.containerId).toBe("idle-container");
                timeline.push("remove");
                return { service: observation.service, action: "removed" as const };
              }),
            apply: (built) =>
              Effect.gen(function* () {
                const reservations = yield* readGlobalConsumerReservations(["joined", "idle"]).pipe(
                  Effect.provide(leaseLayer),
                  Effect.orDie,
                );
                expect(
                  reservations.map((entry) => ({
                    services: entry.services,
                    exclusive: entry.exclusive?.slice().sort(),
                  })),
                ).toEqual([{ services: ["idle", "joined", "selected"], exclusive: ["idle", "joined"] }]);
                expect(Object.keys(built.services)).toEqual(["selected", "joined"]);
                timeline.push("apply");
                return { changed: true };
              }),
          },
        },
        (built) =>
          Effect.gen(function* () {
            timeline.push("build");
            if (failBuild) return yield* Effect.fail(failure("joined"));
            return yield* build(built);
          }),
      ),
    );
    expect(timeline).toEqual(failBuild ? ["build"] : ["build", "remove", "apply"]);
    expect(outcome.failures.map((entry) => entry.names)).toEqual(failBuild ? [["selected", "joined"]] : []);
    if (failBuild) expect(outcome.builtPlan).toEqual(recorded);
  },
);

test.each(["existing-exclusive", "new-exclusive"] as const)(
  "consumer admission refuses %s sibling use and releases the claim",
  async (direction) => {
    const holder = { ...globalPlan, id: AppId.make("holder"), name: "holding-app" };
    const contender = planWith([service("sibling")]);
    let admitted = false;
    const result = await Effect.runPromise(
      withGlobalMutation(
        Effect.gen(function* () {
          const denied = yield* withGlobalConsumerReservation(
            holder,
            ["sibling"],
            Effect.result(
              withGlobalConsumerReservation(
                contender,
                ["sibling"],
                Effect.sync(() => {
                  admitted = true;
                }),
                direction === "new-exclusive" ? ["sibling"] : [],
              ),
            ),
            direction === "existing-exclusive" ? ["sibling"] : [],
          );
          const after = yield* readGlobalConsumerReservations(["sibling"]);
          const retry = yield* withGlobalConsumerReservation(
            contender,
            ["sibling"],
            Effect.succeed("admitted"),
            ["sibling"],
          );
          return { denied, after, retry };
        }),
      ).pipe(Effect.provide(leaseLayer)),
    );
    expect(result.denied).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "GlobalAppError",
        operation: "consumer-admission",
      },
    });
    expect(admitted).toBe(false);
    expect(result.after).toEqual([]);
    expect(result.retry).toBe("admitted");
  },
);
const failure = (name: string, remediation?: string) =>
  new ServiceStartError({
    service: name,
    providerId: "lando",
    operation: "apply",
    message: `Cannot start ${name}`,
    remediation:
      remediation ??
      `Inspect \`lando logs -s ${name}\`, fix the service configuration or image, and start the app again.`,
  });
const refs = (plan: AppPlanBase) => Object.values(plan.services).map((service) => service.artifact);

describe("global service groups", () => {
  test("a failed group retains its created containers and leaves successful groups running", async () => {
    const plan = planWith([service("working"), service("broken"), service("later")]);
    const created = new Set<string>();
    const cleanup: string[] = [];
    const error = failure("broken", "Repair the dependency and retry.");
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (group) =>
        Effect.gen(function* () {
          for (const name of Object.keys(group.services)) created.add(name);
          if (group.services[ServiceName.make("broken")] !== undefined) return yield* Effect.fail(error);
          return { changed: true };
        }),
      bringDown: (target) =>
        Effect.sync(() => {
          cleanup.push(String(target.app));
          created.clear();
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        { provider, services: Object.values(plan.services), options: { reconcile: false } },
        build,
      ),
    );
    expect([...created]).toEqual(["working", "broken", "later"]);
    expect(cleanup).toEqual([]);
    expect(outcome.services.map((service) => String(service.name))).toEqual(["working", "later"]);
    expect(outcome.failures).toEqual([{ names: [ServiceName.make("broken")], error }]);
  });
  describe("#2312 the record after a failed group", () => {
    const store = { name: "first-data", scope: "service" as const, kind: "data" as const };
    const first: ServicePlan = {
      ...service("first"),
      artifact: { kind: "ref", ref: "built:first" },
      mounts: [
        {
          type: "volume",
          store: store.name,
          target: PortablePath.make("/data"),
          origin: "service",
          readOnly: false,
        },
      ],
    };
    const second = service("second");
    const routed = (
      services: ReadonlyArray<ServicePlan>,
      routes: Readonly<Record<string, string>>,
    ): AppPlan => {
      const owners = Object.keys(routes);
      return {
        ...planWith(
          services.map((entry) =>
            owners.includes(entry.name)
              ? { ...entry, routes: [{ index: owners.indexOf(entry.name) }] }
              : entry,
          ),
        ),
        stores: [store],
        routes: Object.entries(routes).map(([name, hostname]) => ({
          priority: 2,
          hostname,
          scheme: "http",
          service: ServiceName.make(name),
          backend: { service: ServiceName.make(name), protocol: "http", port: PortNumber.make(80) },
        })),
      };
    };
    /** Applies both services, failing `first` in or just after its provider apply. */
    const run = async (input: {
      readonly plan: AppPlan;
      readonly recorded: AppPlan;
      readonly recordedPlan: AppPlan;
      readonly complete: boolean;
      readonly fails: "in the apply" | "after the apply";
    }) => {
      let saved: AppliedAppPlan = appliedPlanRecord(input.recorded);
      const memory = makeTestStateStore().service;
      let releases = 0;
      const outcome = await Effect.runPromise(
        applyGlobalServiceGroups(
          input.plan,
          {
            services: Object.values(input.plan.services),
            recordedPlan: input.recordedPlan,
            options: { reconcile: input.complete, complete: input.complete },
            provider: {
              ...TestRuntimeProvider,
              locateVolume: () => Effect.succeed({ coordinationKey: store.name, nativeName: store.name }),
              apply: (group, options) =>
                Effect.gen(function* () {
                  if (input.fails === "in the apply" && Object.hasOwn(group.services, "first"))
                    return yield* Effect.fail(failure("first"));
                  saved = mergeAppliedPlan(saved, options.recordedPlan ?? group, options);
                  return { changed: true };
                }),
            },
          },
          build,
          {
            ...memory,
            // Each group holds the volume lock around its provider apply; `first` releases it first.
            withLock: (key, body, options) =>
              memory.withLock(key, body, options).pipe(
                Effect.flatMap((value) =>
                  input.fails === "after the apply" &&
                  options?.resource === `volume ${store.name}` &&
                  releases++ === 0
                    ? Effect.fail(
                        new StateStoreError({
                          reason: "lock",
                          operation: "withLock",
                          remediation: "Retry the command.",
                        }),
                      )
                    : Effect.succeed(value),
                ),
              ),
          },
        ),
      );
      expect(outcome.failures.map(({ names }) => names)).toEqual([["first"]]);
      expect(outcome.services.map(({ name }) => String(name))).toEqual(["second"]);
      expect(saved.services[second.name]?.artifact).toEqual({ kind: "ref", ref: "built:second" });
      return saved.routes.map(({ hostname, service: owner }) => [String(owner), String(hostname)]);
    };

    // A rebuild asks for `complete`; a selected start merges into the record instead.
    test.each([
      { complete: true, fails: "after the apply", hostname: "new.lndo.site" },
      { complete: true, fails: "in the apply", hostname: "old.lndo.site" },
      { complete: false, fails: "after the apply", hostname: "new.lndo.site" },
      { complete: false, fails: "in the apply", hostname: "old.lndo.site" },
    ] as const)(
      "keeps the metadata its failed service was applied with (complete $complete, fails $fails)",
      async ({ complete, fails, hostname }) => {
        const recorded = routed([first, second], { first: "old.lndo.site" });
        const plan = routed([first, second], { first: "new.lndo.site" });

        expect(await run({ plan, recorded, recordedPlan: recorded, complete, fails })).toEqual([
          ["first", hostname],
        ]);
      },
    );

    test("lets a selected start give a stopped service's hostname to a later group", async () => {
      const recorded = routed([first, second], { first: "shared.lndo.site" });
      const plan = routed([first, second], { second: "shared.lndo.site" });

      const routes = await run({
        plan,
        recorded,
        // A stopped service is observed without its routes.
        recordedPlan: routed([first, second], {}),
        complete: false,
        fails: "in the apply",
      });

      expect(routes).toContainEqual(["second", "shared.lndo.site"]);
    });
  });

  test("an empty selection leaves the plan unchanged without building or applying", async () => {
    // Given a plan with no selected services and callbacks that must not run.
    const plan = planWith([service("unselected")]);
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: () => Effect.die(new Error("Unexpected apply")),
    };
    // When no service groups are selected.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(plan, { provider, services: [], options: { reconcile: false } }, () =>
        Effect.die(new Error("Unexpected build")),
      ),
    );
    // Then the original plan is returned with no successes or failures.
    expect(outcome.builtPlan).toBe(plan);
    expect(outcome.services).toEqual([]);
    expect(outcome.failures).toEqual([]);
  });

  test("merges each group's artifact outcomes into the invocation result", async () => {
    // Given independent services that build in separate groups.
    const first = service("first");
    const second = service("second");
    const plan = planWith([first, second]);
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: () => Effect.succeed({ changed: true }),
    };
    // When each group resolves its own artifact.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        { provider, services: [first, second], options: { reconcile: false } },
        (group) =>
          Effect.succeed({
            plan: group,
            artifacts: new Map(
              Object.values(group.services).map((service) => [
                String(service.name),
                {
                  ref: `built:${String(service.name)}`,
                  digest: `sha256:${String(service.name)}`,
                  outcome: "built" as const,
                },
              ]),
            ),
          }),
      ),
    );
    // Then one invocation map carries every group's outcome.
    expect([...outcome.artifacts.entries()].sort()).toEqual([
      ["first", { ref: "built:first", digest: "sha256:first", outcome: "built" }],
      ["second", { ref: "built:second", digest: "sha256:second", outcome: "built" }],
    ]);
  });

  test("groups reverse edges and transitive dependencies in plan order", async () => {
    // Given interleaved independent services and a reverse, transitive chain.
    const plan = planWith([service("a"), service("solo"), service("c", ["b"]), service("b", ["a"])]);
    const applied: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (plan) =>
        Effect.sync(() => {
          applied.push(Object.keys(plan.services));
          return { changed: true };
        }),
    };
    // When the groups are built and applied.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          options: { reconcile: false },
        },
        build,
      ),
    );
    // Then connectivity is undirected and every group preserves plan order.
    expect(applied).toEqual([["a", "c", "b"], ["solo"]]);
    expect(outcome.services.map((service) => String(service.name))).toEqual(["a", "solo", "c", "b"]);
    expect(outcome.failures).toEqual([]);
  });

  test("reports each start warning once before fanning out, even when every build fails", async () => {
    // Given two independent groups whose services both declare dotenv files.
    const withDotenv = (name: string): ServicePlan =>
      makeServicePlanFixture({
        ...service(name),
        dotenv: { file: ".env", values: { A: "1" } },
      });
    const plan = planWith([withDotenv("first"), withDotenv("second")]);
    const warnings = makeCommandWarnings();
    const warningsBeforeBuild: (string | undefined)[][] = [];
    // When both builds fail.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider: TestRuntimeProvider,
          services: Object.values(plan.services),
          options: { reconcile: false },
        },
        (plan) =>
          Effect.gen(function* () {
            warningsBeforeBuild.push((yield* warnings.list).map(({ context }) => context?.service));
            return yield* Effect.fail(failure(Object.keys(plan.services).join(",")));
          }),
      ).pipe(Effect.provideService(CommandWarnings, warnings)),
    );
    // Then each service's warning was recorded once, before any group built.
    expect(outcome.failures).toHaveLength(2);
    expect(warningsBeforeBuild).toEqual([
      ["first", "second"],
      ["first", "second"],
    ]);
    expect(
      (await Effect.runPromise(warnings.list)).map(({ code, context }) => [code, context?.service]),
    ).toEqual([
      ["LANDO_DOTENV_NOT_WRITTEN", "first"],
      ["LANDO_DOTENV_NOT_WRITTEN", "second"],
    ]);
  });

  test("a denied readiness callback prevents later global groups from starting", async () => {
    const plan = planWith([service("first"), service("second")]);
    const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check permissions." });
    const calls: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (group) => {
        calls.push(Object.keys(group.services));
        return Effect.fail(denied);
      },
    };
    const exit = await Effect.runPromiseExit(
      applyGlobalServiceGroups(
        plan,
        { provider, services: Object.values(plan.services), options: { reconcile: false } },
        build,
      ),
    );
    expect(calls).toEqual([["first"]]);
    if (Exit.isSuccess(exit)) throw new Error("Expected denial");
    expect(Cause.squash(exit.cause)).toBe(denied);
  });

  test("a build failure does not prevent another group from starting", async () => {
    // Given an independent group whose build fails.
    const plan = planWith([service("broken"), service("working")]);
    const error = failure("broken");
    const applied: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (plan) =>
        Effect.sync(() => {
          applied.push(Object.keys(plan.services));
          return { changed: true };
        }),
    };
    // When all groups are attempted.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          options: { reconcile: false },
        },
        (plan) =>
          plan.services[ServiceName.make("broken")] === undefined ? build(plan) : Effect.fail(error),
      ),
    );
    // Then the original build error is retained and only the built group is applied.
    expect(outcome.failures).toEqual([{ names: [ServiceName.make("broken")], error }]);
    expect(outcome.failures[0]?.error).toBe(error);
    expect(applied).toEqual([["working"]]);
    expect(outcome.services.map((service) => String(service.name))).toEqual(["working"]);
  });

  test("every group failing returns an outcome with the first original error unchanged", async () => {
    // Given two groups that fail with different original errors.
    const plan = planWith([service("first"), service("second")]);
    const first = failure("first");
    const second = failure("second");
    const attempts: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (plan) =>
        Effect.sync(() => {
          attempts.push(Object.keys(plan.services));
        }).pipe(
          Effect.andThen(
            Effect.fail(plan.services[ServiceName.make("first")] === undefined ? second : first),
          ),
        ),
    };
    // When both applies fail.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          options: { reconcile: false },
        },
        build,
      ),
    );
    // Then reconciliation receives every failure and no aggregate replaces the first error.
    expect(outcome.services).toEqual([]);
    expect(outcome.failures).toEqual([
      { names: [ServiceName.make("first")], error: first },
      { names: [ServiceName.make("second")], error: second },
    ]);
    expect(globalServiceGroupError("start", outcome)).toBe(first);
    expect(attempts).toEqual([["first"], ["second"]]);
  });

  test.each([
    ["build", "interruption"],
    ["apply", "interruption"],
    ["build", "defect"],
    ["apply", "defect"],
    ["apply", "failure-and-interruption"],
  ] as const)("%s %s propagates without attempting later groups", async (stage, kind) => {
    // Given a first group that interrupts or defects at the selected stage.
    const plan = planWith([service("first"), service("second")]);
    const fatal =
      kind === "failure-and-interruption"
        ? Effect.failCause(mergeFailure(Cause.fail(failure("first")), Cause.interrupt(42), "cleanup"))
        : kind === "interruption"
          ? Effect.interrupt
          : Effect.die(new Error("group defect"));
    const attempts: string[][] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: () => (stage === "apply" ? fatal : Effect.succeed({ changed: true })),
    };
    // When groups execute.
    const exit = await Effect.runPromiseExit(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          options: { reconcile: false },
        },
        (plan) =>
          Effect.sync(() => {
            attempts.push(Object.keys(plan.services));
          }).pipe(Effect.andThen(stage === "build" ? fatal : build(plan))),
      ),
    );
    // Then the fatal cause retains its class and later groups are not started.
    expect(
      Exit.isFailure(exit) &&
        (kind === "failure-and-interruption"
          ? Cause.hasInterrupts(exit.cause) && Cause.hasFails(exit.cause)
          : kind === "interruption"
            ? Cause.hasInterruptsOnly(exit.cause)
            : Cause.hasDies(exit.cause)),
    ).toBe(true);
    expect(attempts).toEqual([["first"]]);
  });

  test("non-reconcile selected start preserves previously built unselected services", async () => {
    // Given a loaded unbuilt plan and an existing built record.
    const selected = service("mailpit");
    const plan = planWith([selected, service("traefik")]);
    let recorded = appliedPlanRecord((await Effect.runPromise(build(plan))).plan);
    const optionsSeen: ApplyOptions[] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (plan, options) =>
        Effect.sync(() => {
          optionsSeen.push(options);
          const incoming = options.recordedPlan ?? appliedPlanRecord(plan);
          recorded = { ...incoming, services: { ...recorded.services, ...incoming.services } };
          return { changed: true };
        }),
    };
    // When only mailpit starts without reconciliation.
    await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: [selected],
          options: { reconcile: false },
        },
        build,
      ),
    );
    // Then the provider receives no unbuilt full-plan override.
    expect(optionsSeen[0]).not.toHaveProperty("recordedPlan");
    expect(optionsSeen[0]?.completionPlan?.services[ServiceName.make("mailpit")]?.artifact).toEqual({
      kind: "ref",
      ref: "built:mailpit",
    });
    expect(optionsSeen[0]?.completionPlan?.services[ServiceName.make("traefik")]?.artifact).toEqual({
      kind: "ref",
      ref: "unbuilt:traefik",
    });
    expect(refs(recorded)).toEqual([
      { kind: "ref", ref: "built:mailpit" },
      { kind: "ref", ref: "built:traefik" },
    ]);
  });

  test("a complete apply records only the groups applied so far, then the whole plan", async () => {
    // Given independent services without an earlier record.
    const plan = planWith([service("mailpit"), service("traefik")]);
    const records: AppliedAppPlan[] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (plan, options) =>
        Effect.sync(() => {
          records.push(options.recordedPlan ?? appliedPlanRecord(plan));
          return { changed: true };
        }),
    };
    // When a whole-app operation applies both groups.
    await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          recordedPlan: planWith([]),
          options: { reconcile: true, complete: true },
        },
        build,
      ),
    );
    // Then no record claims a service before its own group applies.
    expect(records.map(refs)).toEqual([
      [{ kind: "ref", ref: "built:mailpit" }],
      [
        { kind: "ref", ref: "built:mailpit" },
        { kind: "ref", ref: "built:traefik" },
      ],
    ]);
  });

  test("partial error inherits tagged remediation with singular and plural agreement", () => {
    // Given one failed group and several running services.
    const cause = failure("ssh-agent", "Repair the bind source.");
    // When the aggregate is constructed.
    const error = globalServiceGroupError("start", {
      services: [service("mailpit"), service("traefik"), service("traefik-diagnostics")],
      failures: [{ names: ["ssh-agent"], error: cause }],
    });
    // Then the remediation is dedupe-friendly and the cause remains intact.
    expect(error?.message).toBe(
      "Global service ssh-agent failed to start; mailpit, traefik, traefik-diagnostics are running.",
    );
    expect(error?.remediation).toBe("Repair the bind source.");
    expect(error?.cause).toBe(cause);
  });

  test("applies the resolved debugger address while building and recording neutral plans", async () => {
    // Given a service that requests the debugger alias and a configured debugger host.
    const plan = planWith([
      { ...service("debuggable"), hostAliases: [{ hostname: DEBUGGER_HOST_ALIAS, ip: HOST_GATEWAY_TARGET }] },
    ]);
    const built: AppPlan[] = [];
    const applied: AppPlan[] = [];
    const recorded: AppliedAppPlan[] = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      apply: (group, options) =>
        Effect.sync(() => {
          applied.push(group);
          if (options?.recordedPlan !== undefined) recorded.push(options.recordedPlan);
          return { changed: true };
        }),
    };
    const config = Schema.decodeUnknownSync(GlobalConfig)({ debugger: { host: "192.0.2.40" } });
    // When the groups are built and applied.
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          provider,
          services: Object.values(plan.services),
          recordedPlan: planWith([]),
          options: { reconcile: true },
        },
        (value) => {
          built.push(value);
          return build(value);
        },
      ).pipe(
        Effect.provideService(
          ConfigService,
          ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
        ),
      ),
    );
    // Then only the provider receives the resolved address.
    const alias = (value: AppPlanBase) => value.services[ServiceName.make("debuggable")]?.hostAliases[0]?.ip;
    expect(outcome.failures).toEqual([]);
    expect(applied.map(alias)).toEqual(["192.0.2.40"]);
    expect(built.map(alias)).toEqual([HOST_GATEWAY_TARGET]);
    expect(recorded.map(alias)).toEqual([HOST_GATEWAY_TARGET]);
    expect(alias(outcome.builtPlan)).toBe(HOST_GATEWAY_TARGET);
  });

  test("no failures produce no aggregate error", () => {
    // Given a successful service outcome.
    const outcome = { services: [service("working")], failures: [] };
    // When an aggregate error is requested.
    const error = globalServiceGroupError("start", outcome);
    // Then success is not reported as a partial failure.
    expect(error).toBeUndefined();
  });

  test.each([
    [
      "start",
      "Fix the error above, then run `lando global:start` to retry the global services. Run `lando doctor` if the failure persists.",
    ],
    [
      "rebuild",
      "Fix the error above, then run `lando global:rebuild`. Run `lando doctor` if the failure persists.",
    ],
  ] as const)("partial %s errors use operation-specific fallback remediation", (operation, remediation) => {
    // Given multiple failed services whose cause has no tagged remediation, and one running service.
    const cause = new Error("broken without tagged remediation");
    // When the aggregate is constructed for the selected operation.
    const error = globalServiceGroupError(operation, {
      services: [service("working")],
      failures: [{ names: ["broken", "dependent"], error: cause }],
    });
    // Then fallback instructions match the operation and grammar matches the service counts.
    if (error === undefined || !(error instanceof GlobalAppError)) throw new Error("expected GlobalAppError");
    expect(error.remediation).toBe(remediation);
    expect(error.message).toBe(
      `Global services broken, dependent failed to ${operation}; working is running.`,
    );
    expect(error.cause).toBe(cause);
  });
});

test("post-build admission failure preserves an earlier applied group and skips the stale group", async () => {
  const first = service("first");
  const second = service("second");
  const plan = planWith([first, second]);
  const applied: string[] = [];
  const timeline: string[] = [];
  let admitted = true;
  const changed = new GlobalAppError({
    operation: "startup-admission",
    message: "Saved policy changed during the second build.",
    remediation: "Retry with the current policy.",
  });
  const outcome = await Effect.runPromise(
    applyGlobalServiceGroups(
      plan,
      {
        provider: {
          ...TestRuntimeProvider,
          apply: (group) =>
            Effect.sync(() => {
              const name = Object.keys(group.services)[0];
              if (name === undefined) throw new Error("expected selected group");
              applied.push(name);
              timeline.push(`apply:${name}`);
              return { changed: true };
            }),
        },
        services: [first, second],
        options: { reconcile: false },
        beforeApply: Effect.suspend(() => {
          timeline.push("admission");
          return admitted ? Effect.void : Effect.fail(changed);
        }),
      },
      (group) =>
        Effect.sync(() => {
          const name = Object.keys(group.services)[0];
          timeline.push(`build:${name}`);
          if (name === "second") admitted = false;
          return { plan: group, artifacts: new Map() };
        }),
    ),
  );
  expect(timeline).toEqual([
    "build:first",
    "admission",
    "admission",
    "apply:first",
    "build:second",
    "admission",
  ]);
  expect(applied).toEqual(["first"]);
  expect(outcome.services.map((service) => service.name)).toEqual([first.name]);
  expect(outcome.failures).toEqual([{ names: [second.name], error: changed }]);
  const error = globalServiceGroupError("start", outcome);
  expect(error).toMatchObject({ _tag: "GlobalAppError", operation: "start", cause: changed });
  expect(error?.message).toContain("first is running");
});

test("each global group reserves its selected IDs inside provider apply while sharing one environment session", async () => {
  const first = service("first");
  const second = service("second");
  const plan = planWith([first, second]);
  const observed: string[][] = [];
  let sessions = 0;
  const resolver = EnvironmentValueResolver.of({
    openSession: () =>
      Effect.sync(() => {
        sessions++;
        return {
          resolveEnvironment: () => Effect.succeed({}),
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
        };
      }),
  });
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    apply: (group) =>
      Effect.gen(function* () {
        const records = yield* readGlobalConsumerReservations(["first", "second"]);
        expect(records).toHaveLength(1);
        expect(records[0]?.app.kind).toBe("global");
        expect(records[0]?.app.root).toBe(root);
        expect(records[0]?.services).toEqual(Object.keys(group.services));
        observed.push([...(records[0]?.services ?? [])]);
        return { changed: true };
      }).pipe(Effect.provide(leaseLayer), Effect.orDie),
  };
  await Effect.runPromise(
    withGlobalMutation(
      applyGlobalServiceGroupsEffect(
        plan,
        {
          provider: await Effect.runPromise(prepareProvider(provider)),
          services: [first, second],
          options: { reconcile: false },
        },
        build,
      ).pipe(Effect.provideService(EnvironmentValueResolver, resolver)),
    ).pipe(Effect.provide(leaseLayer)),
  );
  expect(sessions).toBe(1);
  expect(observed).toEqual([["first"], ["second"]]);
});

describe("the volumes of a global group", () => {
  const withVolumes = (name: string, ...stores: ReadonlyArray<string>): ServicePlan => ({
    ...service(name),
    mounts: stores.map((store) => ({
      type: "volume",
      store,
      target: PortablePath.make(`/data/${store}`),
      readOnly: false,
    })),
  });
  const services = [
    withVolumes("first", "first-data", "shared-data"),
    withVolumes("second", "second-data", "shared-data"),
    withVolumes("idle", "idle-data"),
  ];
  const plan: AppPlan = {
    ...planWith(services),
    stores: ["first-data", "second-data", "shared-data", "idle-data"].map((name) => ({
      name,
      scope: "app",
      kind: "data",
    })),
    networking: {
      perAppBridge: { name: "global-bridge", driver: "bridge", aliases: {} },
      authoredNetworks: [
        {
          name: "second-net",
          key: "second-net",
          external: false,
          members: { [ServiceName.make("second")]: { aliases: [] } },
        },
      ],
    },
  };
  const names = (applied: AppPlanBase | undefined) => applied?.stores.map(({ name }) => name);

  /** Applies `first` and `second`, each in its own group, against a provider that keeps its record. */
  const run = async (input: Pick<ApplyOptions, "complete"> & { readonly recordedPlan?: AppPlanBase }) => {
    const groups: AppPlan[] = [];
    const completions: Array<AppPlanBase | undefined> = [];
    const built: AppPlan[] = [];
    let saved: AppliedAppPlan | undefined;
    const outcome = await Effect.runPromise(
      applyGlobalServiceGroups(
        plan,
        {
          services: services.slice(0, 2),
          ...(input.recordedPlan === undefined ? {} : { recordedPlan: input.recordedPlan }),
          options: {
            reconcile: false,
            ...(input.complete === undefined ? {} : { complete: input.complete }),
          },
          provider: {
            ...TestRuntimeProvider,
            locateVolume: ({ store }) => Effect.succeed({ coordinationKey: store, nativeName: store }),
            apply: (group, options) =>
              Effect.sync(() => {
                groups.push(group);
                completions.push(options.completionPlan);
                saved = mergeAppliedPlan(saved, options.recordedPlan ?? group, options);
                return { changed: true };
              }),
          },
        },
        (group) => {
          built.push(group);
          return build(group);
        },
      ),
    );
    return { groups, completions, built, saved, outcome };
  };

  test("reach the provider only with the group that mounts them", async () => {
    const { groups, built } = await run({});

    const expected = [
      ["first-data", "shared-data"],
      ["second-data", "shared-data"],
    ];
    expect(groups.map(names)).toEqual(expected);
    expect(built.map(names)).toEqual(expected);
  });

  test("stay known to the plan a group completes against", async () => {
    const { completions, outcome } = await run({});

    for (const completion of completions) {
      expect(names(completion)).toEqual(names(plan));
      expect(Object.keys(completion?.services ?? {})).toEqual(["first", "second", "idle"]);
    }
    expect(names(outcome.builtPlan)).toEqual(names(plan));
  });

  test("and every started service and network end up in the saved record", async () => {
    const fresh = await run({});
    const recorded = await run({ recordedPlan: planWith([]) });

    for (const { saved } of [fresh, recorded]) {
      expect(Object.keys(saved?.services ?? {})).toEqual(["first", "second"]);
      expect([...(names(saved) ?? [])].sort()).toEqual(["first-data", "second-data", "shared-data"]);
      expect(saved?.networking?.authoredNetworks?.map(({ name }) => name)).toEqual(["second-net"]);
    }
  });

  test("of a service that is not started do not count as left behind by a replaced app", async () => {
    const warnings = makeCommandWarnings();
    const start = (replacement: AppPlan) =>
      Effect.runPromise(
        applyGlobalServiceGroups(
          plan,
          {
            services: services.slice(0, 1),
            replacement,
            options: { reconcile: false },
            provider: {
              ...TestRuntimeProvider,
              locateVolume: ({ store }) => Effect.succeed({ coordinationKey: store, nativeName: store }),
              bringDown: () =>
                Effect.succeed({ kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 } }),
              apply: () => Effect.succeed({ changed: true }),
            },
          },
          build,
        ).pipe(Effect.provideService(CommandWarnings, CommandWarnings.of(warnings))),
      );

    const outcome = await start(plan);

    expect(outcome.failures).toEqual([]);
    expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).not.toContain(
      "LANDO_GLOBAL_VOLUMES_RETAINED",
    );
  });
});
