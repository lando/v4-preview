import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dockerEngineIdentity } from "@lando/container-runtime/engine-identity";
import { AppPlacementError, AppResolveError, FileSyncSelectionError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { AppPlanner, GlobalAppService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { execApp } from "../../src/operations/exec.ts";
import { infoApp } from "../../src/operations/info.ts";
import { logsApp } from "../../src/operations/logs.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { stopApp } from "../../src/operations/stop.ts";
import {
  ensureAppPlacement,
  observedAppPlan,
  resolveAppPlacement,
} from "../../src/providers/app-placement.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const desired = { ...plan, provider: ProviderId.make("docker") };
const applied = {
  ...plan,
  provider: ProviderId.make("lando"),
  identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
};
const app = { kind: "user" as const, id: desired.id, root: desired.root };
const target = { app, root: desired.root, plan: desired };

const observations: ReadonlyArray<{
  readonly name: string;
  readonly run: Effect.Effect<
    { readonly app: string },
    Effect.Error<ReturnType<typeof infoApp>> | Effect.Error<ReturnType<typeof logsApp>>,
    Effect.Services<ReturnType<typeof infoApp>> | Effect.Services<ReturnType<typeof logsApp>>
  >;
}> = [
  { name: "info", run: infoApp() },
  { name: "logs", run: logsApp() },
];
for (const operation of observations) {
  test(`${operation.name} reads applied placement when desired planning is unavailable`, async () => {
    let planningAttempts = 0;
    const harness = makeHarness({
      plannedApp: desired,
      appliedPlans: [applied],
      resolveAppliedPlan: () => Effect.succeed(applied),
    });
    try {
      const result = await Effect.runPromise(
        withResolvedCwd(
          plan.root,
          operation.run.pipe(
            Effect.provideService(
              AppPlanner,
              AppPlanner.of({
                plan: () => {
                  planningAttempts += 1;
                  return operation.name === "info"
                    ? Effect.fail(
                        new FileSyncSelectionError({
                          reason: "missing",
                          candidates: [],
                          message: "Desired engine is unavailable",
                          remediation: "Install the desired file-sync engine.",
                        }),
                      )
                    : Effect.die("logs must not plan desired state");
                },
              }),
            ),
          ),
        ).pipe(Effect.provide(harness.layer)),
      );
      expect(result.app).toBe(applied.name);
      expect(planningAttempts).toBe(operation.name === "info" ? 1 : 0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

test("user start preserves a required global service placement failure at top level", async () => {
  const appliedPlans: AppPlan[] = [];
  let applies = 0;
  const plannedApp = { ...plan, requires: { globalServices: ["traefik"] } };
  const harness = makeHarness({
    plannedApp,
    appliedPlans,
    onApply: () => {
      applies += 1;
    },
  });
  const root = AbsolutePath.make(join(harness.userDataRoot, "global"));
  appliedPlans.push({
    ...applied,
    id: AppId.make("global"),
    root,
    identity: { appRoot: root, ownerKey: "global" },
  });
  try {
    const result = await Effect.runPromise(
      startApp({}, { plan: plannedApp, app, root: plannedApp.root }).pipe(
        Effect.provideService(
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
            ensureRoot: Effect.die("placement must precede materialization"),
            ensureUserLandofile: Effect.die("placement must precede materialization"),
            regenerateDist: () => Effect.die("placement must precede materialization"),
            ensureRunning: () => Effect.succeed([]),
          }),
        ),
        Effect.provide(harness.layer),
        Effect.provideService(HostProviderOverride, ProviderId.make("docker")),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "AppPlacementError",
        app: { kind: "global" },
        desiredProviderId: "docker",
        realizedProviderId: "lando",
      },
    });
    expect(applies).toBe(0);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

for (const operation of [startApp, rebuildApp, restartApp]) {
  test(`${operation.name} refuses another provider's applied app before apply or teardown`, async () => {
    let mutations = 0;
    const harness = makeHarness({
      plannedApp: desired,
      appliedPlans: [applied],
      onApply: () => {
        mutations += 1;
      },
      onDestroy: () => {
        mutations += 1;
      },
      onStop: () => {
        mutations += 1;
      },
    });
    try {
      const result = await Effect.runPromise(
        operation({}, target).pipe(Effect.provide(harness.layer), Effect.result),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "AppPlacementError",
          app,
          desiredProviderId: "docker",
          realizedProviderId: "lando",
        },
      });
      expect(mutations).toBe(0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

test("observation reuses the applied plan instead of the newly selected provider", async () => {
  const harness = makeHarness({ plannedApp: desired, appliedPlans: [applied] });
  try {
    const result = await Effect.runPromise(observedAppPlan(desired).pipe(Effect.provide(harness.layer)));
    expect(result).toEqual(appliedPlanRecord(applied));
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

const daemonTarget = { app, root: applied.root, plan: applied };
test("explicit destroy retires the recorded app through the selected engine", async () => {
  const recorded = { ...applied, engineIdentity: { fingerprint: "old", endpoint: "unix:///old.sock" } };
  const retired: string[] = [];
  const harness = makeHarness({
    plannedApp: applied,
    appliedPlans: [recorded],
    providerOverrides: { engineIdentity: { fingerprint: "new", endpoint: "unix:///new.sock" } },
    onDestroy: (target, options) => {
      if (options.containers === "remove" && options.removeState) retired.push(target.app);
    },
  });
  try {
    await Effect.runPromise(
      destroyApp({ providerId: applied.provider, yes: true }, daemonTarget).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(retired).toEqual([applied.id]);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});
for (const [name, run] of Object.entries({
  start: startApp({}, daemonTarget),
  restart: restartApp({}, daemonTarget),
  rebuild: rebuildApp({}, daemonTarget),
  stop: stopApp({}, daemonTarget),
  destroy: destroyApp({}, daemonTarget),
  info: infoApp({}, daemonTarget),
  logs: logsApp({}, daemonTarget),
  exec: execApp({ command: ["true"], service: "web" }, daemonTarget),
})) {
  test(`${name} refuses a different daemon without mutating the app`, async () => {
    const recorded = { ...applied, engineIdentity: { fingerprint: "a", endpoint: "unix:///a.sock" } };
    let mutations = 0;
    const harness = makeHarness({
      plannedApp: applied,
      appliedPlans: [recorded],
      providerOverrides: { engineIdentity: { fingerprint: "b", endpoint: "unix:///b.sock" } },
      onBuild: () => {
        mutations++;
      },
      onApply: () => {
        mutations++;
      },
      onStop: () => mutations++,
      onDestroy: () => mutations++,
    });
    try {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            yield* run;
          }),
        ).pipe(Effect.provide(harness.layer)),
      );
      if (result._tag !== "Failure") throw new Error("Expected placement refusal");
      expect(result.failure).toBeInstanceOf(AppPlacementError);
      expect(result.failure.message).toContain("unix:///a.sock");
      expect(result.failure.message).toContain("unix:///b.sock");
      expect(mutations).toBe(0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

const socket = "unix:///a.sock";
const dockerIdentity = (ID: string, endpoint = socket) => {
  const identity = dockerEngineIdentity({ ID }, endpoint);
  if (!identity) throw new Error("Expected a Docker engine identity");
  return identity;
};
for (const [name, recorded, current] of [
  ["same daemon via alias", dockerIdentity("a"), dockerIdentity("a", "tcp://dev:2375")],
  ["Docker reset at the same socket", dockerIdentity("a"), dockerIdentity("b", "/a.sock")],
  ["old record without identity", undefined, dockerIdentity("b")],
  ["unidentified engine", dockerIdentity("a"), undefined],
] as const) {
  test(`start admits ${name}`, async () => {
    const harness = makeHarness({
      plannedApp: applied,
      appliedPlans: [recorded === undefined ? applied : { ...applied, engineIdentity: recorded }],
      providerOverrides: current === undefined ? {} : { engineIdentity: current },
    });
    try {
      const result = await Effect.runPromise(startApp({}, daemonTarget).pipe(Effect.provide(harness.layer)));
      expect(result.servicesStarted.map(({ name }) => name)).toEqual(["web"]);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

test.each(["replaced", "unknown", "no reader", "idle-original", "idle-replaced"] as const)(
  "start checks the current Podman storage marker when selection is %s",
  async (scenario) => {
    const { identity: recorded } = podmanStorage(socket);
    let idle = scenario.startsWith("idle-");
    const current =
      scenario === "unknown" ? undefined : podmanStorage(socket, scenario.endsWith("replaced")).identity;
    const harness = makeHarness({
      plannedApp: applied,
      appliedPlans: [{ ...applied, engineIdentity: recorded }],
      providerOverrides: {
        engineIdentity: recorded,
        ...(scenario === "no reader"
          ? {}
          : { readEngineIdentity: Effect.sync(() => (idle ? undefined : current)) }),
        getStatus: Effect.sync(() => ({ state: idle ? "idle" : "running" })),
        ensureReady: Effect.sync(() => {
          idle = false;
        }),
      },
    });
    try {
      const result = await Effect.runPromise(
        startApp({}, daemonTarget).pipe(Effect.provide(harness.layer), Effect.result),
      );
      if (scenario === "idle-original") {
        expect(result).toMatchObject({ _tag: "Success", success: { servicesStarted: [{ name: "web" }] } });
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure:
            scenario === "no reader"
              ? { _tag: "ProviderUnavailableError", operation: "storage-identity" }
              : { _tag: "AppPlacementError" },
        });
        expect(harness.events.filter(({ _tag }) => _tag === "pre-init" || _tag === "pre-start")).toEqual([]);
      }
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test("ordinary destroy does not offer an explicit waiver for a bound record with no readable marker", async () => {
  const marker = podmanStorage(socket).identity;
  const harness = makeHarness({
    plannedApp: applied,
    appliedPlans: [{ ...applied, engineIdentity: marker }],
    providerOverrides: {
      readEngineIdentity: Effect.succeed(undefined),
      bringDown: () => Effect.die("called native bring-down without a verified marker"),
    },
  });
  try {
    const error = await Effect.runPromise(
      destroyApp({ volumes: true, yes: true }, daemonTarget).pipe(Effect.provide(harness.layer), Effect.flip),
    );
    expect(error).toBeInstanceOf(AppPlacementError);
    if (!(error instanceof AppPlacementError)) throw error;
    expect(error.remediation).not.toContain("--provider=");
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test.each([
  ["unbound", true],
  ["legacy", true],
  ["legacy with bound adoption", true],
  ["bound with unreadable marker", true],
  ["bound with unreadable marker", false],
  ["bound with replacement marker", true],
] as const)(
  "explicit destroy scopes record-only retirement when the applied record is %s (volumes=%s)",
  async (scenario, volumes) => {
    const marker = podmanStorage(socket).identity;
    const legacy = scenario === "legacy" || scenario === "legacy with bound adoption";
    const current =
      scenario === "bound with replacement marker" ? podmanStorage(socket, true).identity : undefined;
    const recorded = appliedPlanRecord(
      scenario === "unbound"
        ? applied
        : { ...applied, engineIdentity: legacy ? dockerIdentity("old") : marker },
    );
    const appliedRecords = new Set([String(recorded.provider), "docker"]);
    const inventories = new Set(appliedRecords);
    const warnings = makeCommandWarnings();
    const harness = makeHarness({
      plannedApp: applied,
      appliedPlans: [recorded],
      providerOverrides: {
        readEngineIdentity: Effect.succeed(current),
        getStatus: Effect.succeed({
          state: scenario === "unbound" || legacy ? "idle" : "running",
        }),
        ensureReady: Effect.die("record-only destroy started the runtime"),
        bringDown: () => Effect.die("record-only destroy called native bring-down"),
      },
    });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const registry = yield* RuntimeProviderRegistry;
          return yield* destroyApp({ providerId: recorded.provider, volumes, yes: true }, daemonTarget).pipe(
            Effect.provideService(RuntimeProviderRegistry, {
              ...registry,
              pruneAppliedPlan: (provider, { appId, appRoot }) =>
                Effect.sync(() => ({
                  status:
                    appId === recorded.id && appRoot === recorded.root && appliedRecords.delete(provider)
                      ? "removed"
                      : "kept",
                })),
            }),
            Effect.provideService(CommandWarnings, warnings),
            Effect.provideService(
              EngineRecords,
              EngineRecords.of({
                groups: () =>
                  Effect.succeed(
                    scenario === "legacy with bound adoption"
                      ? [
                          {
                            engine: marker,
                            resources: [],
                            adoptions: [
                              { previousAppId: recorded.id, dataRoot: recorded.root, receipts: [] },
                            ],
                          },
                        ]
                      : undefined,
                  ),
                observe: Effect.die("not an inventory scan"),
                forget: ({ providerId, root, appIds, binding }) =>
                  Effect.sync(() =>
                    binding === "exact" &&
                    root === recorded.root &&
                    appIds.includes(recorded.id) &&
                    inventories.delete(providerId)
                      ? [{ engine: undefined, resources: ["web"] }]
                      : [],
                  ),
              }),
            ),
            Effect.result,
          );
        }).pipe(Effect.provide(harness.layer)),
      );

      if (scenario === "bound with unreadable marker" || scenario === "legacy with bound adoption") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
        });
        expect([...appliedRecords]).toEqual([recorded.provider, "docker"]);
        expect([...inventories]).toEqual([recorded.provider, "docker"]);
        expect(await Effect.runPromise(warnings.list)).toEqual([]);
        return;
      }
      expect(result).toMatchObject({
        _tag: "Success",
        success: { outcome: "destroyed", servicesDestroyed: [], dataVolumesRemoved: false },
      });
      expect([...appliedRecords]).toEqual(["docker"]);
      expect([...inventories]).toEqual(["docker"]);
      expect(await Effect.runPromise(warnings.list)).toMatchObject([
        {
          code: "LANDO_ENGINE_RECORDS_FORGOTTEN",
          context: { providerId: recorded.provider, resources: "web" },
        },
      ]);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test("ambiguous placement names provider-scoped confirmed destroy commands", async () => {
  const harness = makeHarness({ appliedPlans: [applied, { ...applied, provider: desired.provider }] });
  try {
    const error = await Effect.runPromise(
      resolveAppPlacement(app, desired.provider).pipe(Effect.provide(harness.layer), Effect.flip),
    );
    expect(error).toBeInstanceOf(AppResolveError);
    if (!(error instanceof AppResolveError)) throw error;
    expect(error.remediation).toContain("lando destroy --provider=lando --keep-data --yes");
    expect(error.remediation).toContain("lando destroy --provider=docker --keep-data --yes");
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test("an app on its existing provider may reconcile", async () => {
  const harness = makeHarness({ appliedPlans: [applied] });
  try {
    const result = await Effect.runPromise(
      ensureAppPlacement(app, applied.provider).pipe(Effect.provide(harness.layer)),
    );
    expect(result).toBe(applied.provider);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});
