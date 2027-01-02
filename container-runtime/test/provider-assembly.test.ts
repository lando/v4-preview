import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import {
  AppPlanSanitizer,
  type ApplyOptions,
  ContainerHelperAssets,
  EventService,
  PathsService,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Exit, Layer, Stream } from "effect";
import { dataHelperImage } from "../src/data-plane.ts";
import {
  bindResolvedProviderOps,
  forgetAppliedPlanUnlessKept,
  hasResourceOwnershipRecords,
  listResourceOwnershipRecords,
  makeProviderPlanState,
  makeResourceOwnershipStore,
  noPlanErrorFactory,
  notImplementedError,
  providerHostInputs,
  rememberAppliedPlan,
} from "../src/provider-assembly.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const passthroughRedactor = {
  redactString: (value: string) => value,
  redactPrefix: (value: string) => ({ text: value, open: undefined }),
  redactValue: (value: unknown) => value,
} satisfies Redactor;

const plan = makeAppPlanFixture({
  id: AppId.make("app"),
  name: "app",
  slug: "app",
  root: AbsolutePath.make("/app"),
  provider: ProviderId.make("lando"),
  services: {},
});
const ctx = { providerId: "lando", remediation: "Retry.", env: {} };

const failingPlan = makeAppPlanFixture({
  id: AppId.make("app"),
  name: "app",
  slug: "app",
  root: AbsolutePath.make("/app"),
  provider: ProviderId.make("lando"),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      type: "generic",
      provider: ProviderId.make("lando"),
      artifact: { kind: "ref", ref: "node:22" },
    }),
  },
});

test.each(["missing", "lock-only", "record"] as const)(
  "recorded ownership detects %s state",
  async (state) => {
    const root = await mkdtemp(join(tmpdir(), "lando-recorded-ownership-"));
    try {
      if (state !== "missing") {
        const directory = join(root, "resource-ownership");
        await mkdir(directory);
        await Bun.write(join(directory, state === "record" ? "owner.json" : "owner.json.lock"), "{}");
      }
      expect(await Effect.runPromise(hasResourceOwnershipRecords("test", root))).toBe(state === "record");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
test("recorded ownership lists the decoded summary of every inventory and fails on an unreadable one", async () => {
  // Given one provider's inventories for a user app and a scratch app's managed root.
  const root = await mkdtemp(join(tmpdir(), "lando-listed-ownership-"));
  const access = { enforce: async () => undefined, verify: async () => undefined };
  const state = makePluginStateStore(
    makeStateStore({ privateFileAccess: access }),
    AbsolutePath.make(root),
    access,
  );
  try {
    const store = makeResourceOwnershipStore("lando", state);
    const stores = [{ name: "data", kind: "data", scope: "app" } as const];
    const scratchId = AppId.make("scratch-demo-abcdef");
    const scratchRoot = AbsolutePath.make("/data/scratch/scratch-demo-abcdef/root");
    const scratchPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: scratchId,
      name: scratchId,
      slug: scratchId,
      root: scratchRoot,
      identity: planAppIdentity({ root: scratchRoot }),
      stores,
      primaryService: plan.primaryService,
    });
    expect(await Effect.runPromise(listResourceOwnershipRecords("lando", root, state))).toEqual([]);
    await Effect.runPromise(Effect.all([store.prepare({ ...plan, stores }), store.prepare(scratchPlan)]));

    // When the provider's records are listed.
    const listed = await Effect.runPromise(listResourceOwnershipRecords("lando", root, state));

    // Then each inventory appears once, exactly as its own summary reads it.
    const expected = await Effect.runPromise(
      Effect.all([store.summary(plan.root), store.summary(scratchRoot)]),
    );
    expect(expected).not.toContain(undefined);
    expect(new Set<unknown>(listed)).toEqual(new Set<unknown>(expected));
    await Bun.write(join(root, "resource-ownership", "corrupt.json"), "{");
    const corrupt = await Effect.runPromise(Effect.flip(listResourceOwnershipRecords("lando", root, state)));
    expect(corrupt).toMatchObject({ _tag: "ProviderUnavailableError", operation: "resource-ownership" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const stateOptions = {
  ctx,
  providerId: ProviderId.make("lando"),
  providerName: "provider-lando",
  capabilities: { volumeSnapshot: "native" as const },
  redactor: passthroughRedactor,
  load: () => Effect.succeed(undefined),
  persist: () => Effect.void,
  remove: () => Effect.void,
};
const paths = PathsService.of({
  platform: "wsl",
  roots: {
    userConfRoot: "/conf",
    userCacheRoot: "/cache",
    userDataRoot: "/data",
    systemPluginRoot: "/system",
  },
  pluginsDir: "",
  systemPluginsDir: "",
  pluginStateDir: () => "",
  appPluginsDir: () => "",
  binDir: "",
  installRecordFile: "",
  keysDir: "",
  certsDir: "",
  runtimeDir: "",
  runtimeBinDir: "",
  runtimeRunDir: "",
  runtimeStorageDir: "",
  runtimeConfigDir: "",
  hostProxyRunRoot: "",
  hostProxyRunDir: () => "",
  agentRelayRunDir: () => "",
  providerSocketPath: "",
  providerPidPath: "",
  globalAppRoot: "",
  snapshotsDir: "",
  checkpointsDir: "",
  ownerSnapshotsDir: () => "",
  managedFileLedger: () => "",
  toolDownloadsDir: () => "",
  logsDir: "",
  scratchDir: "",
  transferStagingDir: "",
  tunnelRunDir: "",
  appCacheDir: () => "",
  appPlanCacheFile: () => "",
  shellHistoryFile: () => "",
  fileSyncSessionsDir: "",
  configFile: "",
  configDir: "",
  userIncludesDir: "",
  globalConfigFile: "",
  pluginTrustFile: "",
  projectPluginsDir: "",
});
const resolveContainerHelper: typeof ContainerHelperAssets.Service.resolve = () =>
  Effect.die("helper resolution must stay lazy");
const sanitizeForPersistence = (value: AppPlanBase): AppliedAppPlan => ({
  ...appliedPlanRecord(value),
  name: "sanitized",
});
const hostLayer = Layer.mergeAll(
  Layer.succeed(PathsService, paths),
  Layer.succeed(ContainerHelperAssets, { locate: resolveContainerHelper, resolve: resolveContainerHelper }),
  Layer.succeed(AppPlanSanitizer, { sanitizeForPersistence }),
);

describe("provider assembly", () => {
  for (const recordedPlan of [undefined, { ...plan, name: "recorded" }]) {
    for (const complete of [false, true]) {
      test(`remembers the selected plan with complete=${complete} when recorded=${recordedPlan !== undefined}`, async () => {
        const calls: unknown[] = [];
        const cache = {
          rememberPlan: (value: AppPlanBase, options: { readonly complete?: boolean } = {}) =>
            Effect.sync(() => {
              calls.push([value, options]);
            }),
        };
        await Effect.runPromise(
          rememberAppliedPlan(cache, plan, {
            complete,
            ...(recordedPlan === undefined ? {} : { recordedPlan }),
          }),
        );
        expect(calls).toEqual([[recordedPlan ?? plan, { complete }]]);
      });
    }
  }
  test("recording ignores reconcile, which only forces recreation", async () => {
    const calls: unknown[] = [];
    const cache = {
      rememberPlan: (value: AppPlanBase, options: { readonly complete?: boolean } = {}) =>
        Effect.sync(() => {
          calls.push([value, options]);
        }),
    };
    const reconcileOnly: ApplyOptions = { reconcile: true };
    await Effect.runPromise(rememberAppliedPlan(cache, plan, reconcileOnly));
    expect(calls).toEqual([[plan, { complete: false }]]);
  });
  test("a stop bring-down never forgets applied state", async () => {
    const calls: string[] = [];
    const cache = { forgetPlan: (app: string) => Effect.sync(() => calls.push(app)) };
    await Effect.runPromise(forgetAppliedPlanUnlessKept(cache, plan.id, { containers: "stop" }));
    expect(calls).toEqual([]);
  });
  for (const removeState of [undefined, false, true]) {
    test(`forgets state only when removeState is not false (${removeState})`, async () => {
      const calls: string[] = [];
      const cache = {
        forgetPlan: (app: string) =>
          Effect.sync(() => {
            calls.push(app);
          }),
      };
      await Effect.runPromise(
        forgetAppliedPlanUnlessKept(cache, plan.id, {
          containers: "remove",
          volumes: false,
          ...(removeState === undefined ? {} : { removeState }),
        }),
      );
      expect(calls).toEqual(removeState === false ? [] : [plan.id]);
    });
  }
  test("preserves Podman no-plan fields", () => {
    const factory = noPlanErrorFactory({
      providerId: "podman",
      implementer: "provider-podman",
      remediation: "Run `lando start` (or `lando app:start`) to start the app, then retry.",
    });
    const error = factory(plan.id, "exec");
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      providerId: "podman",
      operation: "exec",
      message:
        'No applied plan found for app "app". provider-podman does implement exec, but the app must be started first.',
      remediation: "Run `lando start` (or `lando app:start`) to start the app, then retry.",
    });
  });
  test("preserves Lando no-plan fields", () => {
    const factory = noPlanErrorFactory({
      providerId: "lando",
      implementer: "The provider",
      remediation:
        "Run `lando start` (or `lando app:start`) to start the app, then retry. Alternatively, pass an AppPlan directly via `target.plan`.",
    });
    const error = factory(plan.id, "logs");
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      providerId: "lando",
      operation: "logs",
      message:
        'No applied plan found for app "app". The provider does implement logs, but the app must be started first.',
      remediation:
        "Run `lando start` (or `lando app:start`) to start the app, then retry. Alternatively, pass an AppPlan directly via `target.plan`.",
    });
  });
  test("preserves the unavailable error fields with a concrete remediation", () => {
    const error = notImplementedError("lando", "exec");
    expect(error.message).toBe("provider-lando does not implement exec.");
    expect(error.providerId).toBe("lando");
    expect(error.operation).toBe("exec");
    expect(error.remediation).toBe(
      "Install or start the selected runtime provider, then re-run the failed command.",
    );
    expect(Object.hasOwn(error, "details")).toBe(false);
  });
  test("omits EventService when the host does not provide it", async () => {
    const inputs = await Effect.runPromise(providerHostInputs.pipe(Effect.provide(hostLayer)));
    expect(Object.hasOwn(inputs, "eventService")).toBe(false);
    expect(inputs.paths).toBe(paths);
    expect(inputs.platform).toBe("wsl");
    expect(inputs.resolveContainerHelper).toBe(resolveContainerHelper);
    expect(inputs.sanitizeAppliedPlan).toBe(sanitizeForPersistence);
  });
  test("keeps the provided EventService", async () => {
    const eventService = EventService.of({
      publish: () => Effect.void,
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("unused"),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    });
    const inputs = await Effect.runPromise(
      providerHostInputs.pipe(Effect.provide(hostLayer), Effect.provideService(EventService, eventService)),
    );
    expect(Object.hasOwn(inputs, "eventService")).toBe(true);
    expect(inputs.eventService).toBe(eventService);
  });
  test("omits dataPlane when there is no API", () => {
    const state = makeProviderPlanState(stateOptions);
    expect(Object.hasOwn(state, "dataPlane")).toBe(false);
    expect(state.appliedPlans.plans.size).toBe(0);
  });
  test("hands the provider's helper acquisition hook to the data plane", async () => {
    // Given: a provider that supplies an API and a pinned-helper acquisition hook.
    const pulled: string[] = [];
    const engine = new FakeEngine();
    const state = makeProviderPlanState({
      ...stateOptions,
      api: engine.api,
      pullHelperImage: (ref) =>
        Effect.sync(() => {
          pulled.push(ref);
          return { ref };
        }),
    });

    // When: a native snapshot needs its commit helper.
    const dataPlane = state.dataPlane;
    if (dataPlane === undefined) return expect(dataPlane).toBeDefined();
    const result = await Effect.runPromise(
      Effect.scoped(dataPlane.snapshotVolume({ volume: { app: plan.id, store: "data" } })).pipe(
        Effect.result,
      ),
    );

    // Then: the hook is asked for the digest ref, and its unverified answer blocks the helper.
    // The snapshot may read its placement marker, but it must not inspect or mutate any other resource.
    expect(pulled).toEqual([dataHelperImage.ref]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProviderInternalError", operation: "snapshotVolume" },
    });
    expect(engine.requests).toEqual([
      { method: "GET", operation: "storage.identity", path: "/volumes/lando-storage-identity-v1" },
    ]);
  });

  test("a partial bring-down never runs afterContainers and keeps applied state for both dispositions", async () => {
    // Given an applied plan whose one container refuses to stop.
    const state = makeProviderPlanState(stateOptions);
    await Effect.runPromise(rememberAppliedPlan(state.appliedPlans, failingPlan, { complete: true }));
    const api = {
      request: (input: { readonly method: string; readonly path: string }) =>
        Effect.sync(() => {
          if (input.method === "GET" && input.path.startsWith("/containers/json?"))
            return { status: 200, body: "[]" };
          if (input.method === "POST") return { status: 500, body: "stop failed" };
          if (input.path.endsWith("/json"))
            return {
              status: 200,
              body: JSON.stringify({
                Id: "id-web",
                Config: {
                  Labels: {
                    "dev.lando.app": failingPlan.id,
                    "dev.lando.app-root": failingPlan.root,
                    "dev.lando.service": "web",
                  },
                },
                State: { Status: "running", Running: true, ExitCode: 0 },
              }),
            };
          return { status: 404, body: "" };
        }),
    };

    for (const options of [
      { containers: "stop" as const },
      { containers: "remove" as const, volumes: false },
    ]) {
      let afterContainers = false;
      // When
      const exit = await Effect.runPromise(
        Effect.exit(
          state.bringDownWith({ api }).app(
            { app: failingPlan.id, plan: failingPlan, options },
            Effect.sync(() => {
              afterContainers = true;
            }),
          ),
        ),
      );

      // Then the barriered cleanup and state removal never ran.
      expect(Exit.isFailure(exit)).toBe(true);
      expect(afterContainers).toBe(false);
      expect(await Effect.runPromise(state.appliedPlans.resolveMutationPlan(failingPlan.id))).toBeDefined();
    }
  });

  test("binds execution-specific before callbacks to shared plan state", async () => {
    const state = makeProviderPlanState(stateOptions);
    await Effect.runPromise(rememberAppliedPlan(state.appliedPlans, plan, { complete: true }));
    const calls: string[] = [];
    const service = {
      restart: () =>
        Effect.sync(() => {
          calls.push("service");
        }),
      waitForExit: () => Effect.die("unused"),
      exec: () => Effect.die("unused"),
      execStream: () => Stream.empty,
      inspect: () => Effect.die("unused"),
    };
    const first = bindResolvedProviderOps(state, {
      readContainerSecrets: () => Effect.succeed([]),
      ctx,
      service,
      noPlanError: (_app, op) => notImplementedError("lando", op),
      before: () =>
        Effect.sync(() => {
          calls.push("first");
        }),
    });
    const second = bindResolvedProviderOps(state, {
      readContainerSecrets: () => Effect.succeed([]),
      ctx,
      service,
      noPlanError: (_app, op) => notImplementedError("lando", op),
      before: () =>
        Effect.sync(() => {
          calls.push("second");
        }),
    });
    await Effect.runPromise(
      Effect.all(
        [
          first.restart({ app: plan.id, service: ServiceName.make("web") }),
          second.restart({ app: plan.id, service: ServiceName.make("web") }),
        ],
        { concurrency: 1 },
      ),
    );
    expect(calls).toEqual(["first", "service", "second", "service"]);
  });
});
