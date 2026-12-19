import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  PortNumber,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import { GlobalAppService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import * as GlobalAppRuntime from "../../src/global-app/runtime.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness } from "../operations/start-progress-topology-support.ts";

test("publication readiness describes the desired engine, not the observed global provider", async () => {
  const harness = makeHarness({ globalServiceIds: ["traefik"] });
  const old = harness.globalAdmission.globalPlan;
  const docker = ProviderId.make("docker");
  const started: string[] = [];
  const runtime = GlobalAppRuntime.layer.pipe(
    Layer.provide(
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          base: harness.runtimeProviderRegistry,
          // Observation may see an old plan that strict creation does not adopt.
          appliedPlansFor: (root, options) =>
            Effect.succeed(root === old.root && options?.observe === true ? [old] : []),
          select: (target) => {
            const id = typeof target === "string" ? target : (target?.provider ?? old.provider);
            return Effect.succeed({
              ...TestRuntimeProvider,
              id,
              engineIdentity: { fingerprint: `${id}-storage`, endpoint: id },
              capabilities: { ...TestRuntimeProvider.capabilities, rootless: id !== docker },
              ensureReady: Effect.sync(() => void started.push(id)),
            });
          },
        }),
      ),
    ),
    Layer.provide(harness.layer),
    Layer.provide(BunFileSystem.layer),
  );
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const global = yield* GlobalAppService;
      if (global.publishEngine === undefined) return yield* Effect.die("missing publication engine");
      return { observed: yield* global.providerId, engine: yield* global.publishEngine({ ready: true }) };
    }).pipe(Effect.provide(runtime), Effect.provideService(HostProviderOverride, docker)),
  );

  expect(result).toEqual({
    observed: old.provider,
    engine: { providerId: docker, fingerprint: "docker-storage", rootless: false },
  });
  expect(started).toEqual([docker]);
});

test.each(["idle", "running", "foreign", "stopped", "status-error", "list-error", "restart-error"] as const)(
  "global reload preserves runtime state and failures for %s",
  async (mode) => {
    const actions: string[] = [];
    const failure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "reload-test",
      message: "runtime failed",
      remediation: "Repair runtime.",
    });
    const harness = makeHarness({ globalServiceIds: ["traefik"] });
    const base = harness.globalAdmission.globalPlan;
    const dataRoot = AbsolutePath.make(harness.userDataRoot);
    const plan = { ...base, identity: { ...planAppIdentity(base), dataRoot } };
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: plan.provider,
      getStatus:
        mode === "status-error"
          ? Effect.fail(failure)
          : Effect.succeed({ state: mode === "idle" ? "idle" : "running" }),
      ensureReady: Effect.die("reload must not start the runtime"),
      list: () =>
        Effect.suspend(() => {
          actions.push("list");
          return mode === "idle" || mode === "list-error"
            ? Effect.fail(failure)
            : Effect.succeed([
                {
                  app: AppId.make("global"),
                  appRoot: plan.root,
                  containerId: "router",
                  labels: {
                    "dev.lando.app": "global",
                    "dev.lando.app-root": plan.root,
                    "dev.lando.service": "traefik",
                    [LANDO_DATA_ROOT_LABEL]: mode === "foreign" ? "/other-data-root" : dataRoot,
                  },
                  providerId: ProviderId.make("lando"),
                  service: ServiceName.make("traefik"),
                  status: mode === "stopped" ? "exited" : "running",
                  publications: { status: "unknown" as const },
                },
              ]);
        }),
      restart: () =>
        Effect.suspend(() => {
          actions.push("restart");
          return mode === "restart-error" ? Effect.fail(failure) : Effect.void;
        }),
    };
    const runtime = GlobalAppRuntime.layer.pipe(
      Layer.provide(
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: harness.runtimeProviderRegistry,
            resolveAppliedPlan: () => Effect.succeed(plan),
            select: () => Effect.succeed(provider),
          }),
        ),
      ),
      Layer.provide(harness.layer),
      Layer.provide(BunFileSystem.layer),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const global = yield* GlobalAppService;
        if (global.restartRunningService === undefined) return yield* Effect.die("runtime reload missing");
        return yield* global.restartRunningService(ServiceName.make("traefik"));
      }).pipe(Effect.provide(runtime), Effect.result),
    );

    if (mode.endsWith("-error")) {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "GlobalAppError",
          operation: "restartRunningService",
          cause: failure,
        },
      });
    } else {
      expect(result).toMatchObject({ _tag: "Success", success: mode === "running" });
    }
    expect(actions).toEqual(
      mode === "idle" || mode === "status-error"
        ? []
        : mode === "stopped" || mode === "list-error" || mode === "foreign"
          ? ["list"]
          : ["list", "restart"],
    );
  },
);

/** A Docker global app whose local Traefik publishes 8080 and 8443 on `bindAddress`. */
const dockerGlobalPublications = (input: { readonly labeled: boolean; readonly bindAddress: string }) => {
  const harness = makeHarness({ globalServiceIds: ["traefik"] });
  const base = harness.globalAdmission.globalPlan;
  const dataRoot = AbsolutePath.make(harness.userDataRoot);
  const docker = ProviderId.make("docker");
  const plan = { ...base, provider: docker, identity: { ...planAppIdentity(base), dataRoot } };
  const service = ServiceName.make("traefik");
  const ports = [80, 443, 8080, 8443].map((port) => PortNumber.make(port));
  const row = (
    appRoot: AbsolutePath,
    labels: Readonly<Record<string, string>>,
    hostPorts: readonly number[],
  ) => ({
    app: plan.id,
    appRoot,
    labels: {
      "dev.lando.app": "global",
      "dev.lando.app-root": appRoot,
      "dev.lando.service": service,
      ...labels,
    },
    service,
    providerId: docker,
    status: "running" as const,
    containerId: appRoot,
    publications: {
      status: "present" as const,
      bindings: hostPorts.map((hostPort) => ({
        bindAddress: input.bindAddress,
        port: PortNumber.make(hostPort),
        hostPort: PortNumber.make(hostPort),
        transport: "tcp" as const,
      })),
    },
  });
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: docker,
    list: () =>
      Effect.succeed([
        row(
          AbsolutePath.make("/other-data-root/global"),
          { [LANDO_DATA_ROOT_LABEL]: "/other-data-root" },
          [80, 443],
        ),
        row(plan.root, input.labeled ? { [LANDO_DATA_ROOT_LABEL]: dataRoot } : {}, [8080, 8443]),
      ]),
  };
  const runtime = GlobalAppRuntime.layer.pipe(
    Layer.provide(
      Layer.succeed(RuntimeProviderRegistry, {
        ...harness.runtimeProviderRegistry,
        appliedPlansFor: (root) => Effect.succeed(root === plan.root ? [appliedPlanRecord(plan)] : []),
        resolveAppliedPlan: (root) =>
          Effect.succeed(root === plan.root ? appliedPlanRecord(plan) : undefined),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.provide(harness.layer),
    Layer.provide(BunFileSystem.layer),
  );
  return { runtime, service, ports };
};

test.each([true, false])(
  "Docker credits local ports only with the local data-root label (%s)",
  async (labeled) => {
    const { runtime, service, ports } = dockerGlobalPublications({ labeled, bindAddress: "0.0.0.0" });
    const owned = await Effect.runPromise(
      Effect.gen(function* () {
        const global = yield* GlobalAppService;
        if (global.ownedPublishPorts === undefined)
          return yield* Effect.die("missing port ownership operation");
        return yield* global.ownedPublishPorts(service, ports);
      }).pipe(Effect.provide(runtime)),
    );
    expect(owned).toEqual(labeled ? [8080, 8443] : []);
  },
);

test.each([
  { requested: "0:0:0:0:0:0:0:1", owned: [8080, 8443] as number[] },
  { requested: "::2", owned: [] as number[] },
])("credits router ports published on $requested by address, not spelling", async ({ requested, owned }) => {
  // Given a runtime that reports the router bindings as ::1.
  const { runtime, service, ports } = dockerGlobalPublications({ labeled: true, bindAddress: "::1" });
  // When
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const global = yield* GlobalAppService;
      if (global.observePublishPorts === undefined)
        return yield* Effect.die("missing port observation operation");
      return yield* global.observePublishPorts(service, ports, requested);
    }).pipe(Effect.provide(runtime)),
  );
  // Then
  expect([...observed.owned]).toEqual(owned);
});

test.each([
  { mode: "supported", reconciled: "shop,quiet <- shop.lndo.site" },
  { mode: "no-names", reconciled: " <- " },
  { mode: "no-capability", reconciled: undefined },
  { mode: "router-stopped", reconciled: undefined },
] as const)(
  "the global router's app networks follow the applied apps on its provider ($mode)",
  async ({ mode, reconciled }) => {
    // Given a global router container and the apps its provider has applied
    const calls: string[] = [];
    const harness = makeHarness({ globalServiceIds: ["traefik"] });
    const base = harness.globalAdmission.globalPlan;
    const dataRoot = AbsolutePath.make(harness.userDataRoot);
    const plan = { ...base, identity: { ...planAppIdentity(base), dataRoot } };
    const service = ServiceName.make("traefik");
    const { router: _globalRouter, ...appBase } = base;
    const app = (id: string, hostnames: ReadonlyArray<string>, provider = plan.provider) => ({
      ...appBase,
      id: AppId.make(id),
      name: id,
      provider,
      routes: hostnames.map((hostname) => ({
        hostname,
        priority: 2,
        scheme: "http" as const,
        service,
        backend: { service, protocol: "http" as const, port: 80 },
      })),
    });
    // A stopped app is applied too; the other provider's app and the global app never take part.
    const applied =
      mode === "no-names"
        ? [plan, app("quiet", [])]
        : [
            plan,
            app("shop", ["shop.lndo.site"]),
            app("quiet", []),
            app("elsewhere", ["x.lndo.site"], ProviderId.make("docker")),
          ];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      id: plan.provider,
      capabilities: { ...TestRuntimeProvider.capabilities, appNetworkAttach: mode !== "no-capability" },
      getStatus: Effect.succeed({ state: "running" }),
      appliedPlans: Effect.sync(() => {
        calls.push("read applied");
        return applied.map(appliedPlanRecord);
      }),
      list: () =>
        Effect.succeed([
          {
            app: AppId.make("global"),
            appRoot: plan.root,
            containerId: "router",
            labels: {
              "dev.lando.app": "global",
              "dev.lando.app-root": plan.root,
              "dev.lando.service": "traefik",
              [LANDO_DATA_ROOT_LABEL]: dataRoot,
            },
            providerId: plan.provider,
            service,
            status: mode === "router-stopped" ? "exited" : "running",
            publications: { status: "unknown" as const },
          },
        ]),
      reconcileAppNetworks: (target, apps, aliases) =>
        Effect.sync(() => {
          calls.push(`${target.service}: ${apps.map(({ id }) => id).join(",")} <- ${aliases.join(",")}`);
          return { failed: [] };
        }),
    };
    const runtime = GlobalAppRuntime.layer.pipe(
      Layer.provide(
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: harness.runtimeProviderRegistry,
            resolveAppliedPlan: () => Effect.succeed(plan),
            select: () => Effect.succeed(provider),
          }),
        ),
      ),
      Layer.provide(harness.layer),
      Layer.provide(BunFileSystem.layer),
    );

    // When
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const global = yield* GlobalAppService;
        if (global.reconcileAppNetworks === undefined) return yield* Effect.die("reconcile missing");
        return yield* global.reconcileAppNetworks(service);
      }).pipe(Effect.provide(runtime)),
    );

    // Then the applied apps are read only when the router runs and can join networks
    expect(result).toEqual(reconciled === undefined ? undefined : { failed: [] });
    expect(calls).toEqual(reconciled === undefined ? [] : ["read applied", `traefik: ${reconciled}`]);
  },
);
