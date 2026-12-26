import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLIED_STATE_VERSION, makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { captureCommandWarnings } from "@lando/engine/services/command-warnings";
import * as Events from "@lando/engine/services/event-service";
import { deriveToolInputSchema, validateToolInput } from "@lando/mcp/registry";
import { makeLandoPaths } from "@lando/paths";
import { encodeCommandResult, identityRedactor } from "@lando/sdk/command-result";
import { MalformedCliFlagValueError, McpToolInputError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  GlobalConfig,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  ConfigService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input.ts";
import { appsListStatusFromInput, listSpec } from "../../src/cli/command-specs/apps.ts";
import {
  APPS_LIST_STATUSES,
  AppsListResultSchema,
  type ListServicesOptions,
  type ListServicesResult,
  appliedPlansDirectory,
  listServices,
  renderAppsListResult,
} from "../../src/cli/commands/list.ts";
import { applyJqToRedactedJsonLine } from "../../src/cli/jq/eval.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const config = Schema.decodeUnknownSync(GlobalConfig)({});

const provideConfig = <A, E, R>(effect: Effect.Effect<A, E, R | ConfigService>) =>
  effect.pipe(
    Effect.provideService(
      ConfigService,
      ConfigService.of({
        load: Effect.succeed(config),
        get: (key) => Effect.succeed(config[key]),
      }),
    ),
  );

const makeServicePlan = (name: string, provider: string) => ({
  name,
  type: "lando.app",
  provider,
  artifact: { kind: "ref", ref: "nginx:alpine" },
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list-runtime-status.test", runtime: 4 },
  extensions: {},
  processUser: { source: "image" },
});

const writeAppliedPlan = async (
  dir: string,
  app: {
    readonly id: string;
    readonly root: string;
    readonly provider: string;
    readonly services?: ReadonlyArray<string>;
  },
): Promise<void> => {
  await mkdir(dir, { recursive: true });
  const serviceNames = app.services ?? ["web"];
  const services = Object.fromEntries(
    serviceNames.map((name) => [name, makeServicePlan(name, app.provider)]),
  );
  await writeFile(
    join(dir, `${app.id}.json`),
    JSON.stringify({
      version: APPLIED_STATE_VERSION,
      data: {
        id: app.id,
        name: app.id,
        slug: app.id,
        root: app.root,
        provider: app.provider,
        services,
        routes: [],
        stores: [],
        fileSync: [],
        metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "apps-list-runtime-status.test", runtime: 4 },
        extensions: {},
      },
    }),
  );
};

const makeRegistry = (
  root: string,
  options: {
    readonly listIds?: ReadonlyArray<string>;
    readonly snapshots?: ReadonlyArray<ProviderRuntimeSnapshot>;
    readonly observeRuntime?: Effect.Effect<ReadonlyArray<ProviderRuntimeSnapshot>, ProviderUnavailableError>;
  },
) => {
  const paths = makeLandoPaths({ userDataRoot: root });
  const stateStore = makeStateStore({ privateFileAccess: ownerOnlyFileAccess });
  const listIds = (options.listIds ?? ["lando"]).map((id) => ProviderId.make(id));
  return makeTestRuntimeProviderRegistry({
    list: Effect.succeed(listIds),
    appliedStateInventory: (id) => {
      const store = makePluginStateStore(
        stateStore,
        AbsolutePath.make(paths.pluginStateDir(`@lando/provider-${id}`)),
        ownerOnlyFileAccess,
      );
      return makeAppliedPlanStore({
        providerId: String(id) === "docker" ? "docker" : "lando",
        layout: "per-app",
      }).listAppliedPlans(store, paths.pluginStateDir(`@lando/provider-${id}`));
    },
    observeRuntime: options.observeRuntime ?? Effect.succeed(options.snapshots ?? []),
  });
};

const cases = [
  { name: "no containers remain", containers: [], providers: ["lando"], status: "stopped" },
  { name: "only stopped containers remain", containers: ["exited"], providers: ["lando"], status: "stopped" },
  { name: "a service is running", containers: ["running", "exited"], providers: ["lando"], status: "active" },
  { name: "the runtime is unreachable", containers: [], providers: [], status: "unknown" },
  { name: "only another provider responds", containers: [], providers: ["docker"], status: "unknown" },
  { name: "its managed provider is idle", containers: [], providers: [], status: "stopped", idle: true },
] as const;

for (const fixture of cases) {
  for (const appId of ["retained", "global"]) {
    test(`reports ${fixture.status} for ${appId} when ${fixture.name}`, async () => {
      // Given a retained plan whose root still exists, independently of container state.
      const root = await mkdtemp(join(tmpdir(), "lando-list-status-"));
      try {
        const canonicalRoot = await realpath(root);
        await writeAppliedPlan(appliedPlansDirectory(root), {
          id: appId,
          root,
          provider: "lando",
          services: ["web", "database"],
        });
        const landoId = ProviderId.make("lando");
        const services: ServiceRuntimeInfo[] = fixture.containers.map((State, index) => ({
          app: AppId.make(appId),
          appRoot: AbsolutePath.make(root),
          service: ServiceName.make(`service-${index}`),
          providerId: landoId,
          containerId: `ctr-${index}`,
          status: State === "running" ? "running" : "exited",
          labels: { [LANDO_DATA_ROOT_LABEL]: canonicalRoot },
          publications: { status: "unknown" },
        }));
        const listIds = new Set<string>(["lando", ...fixture.providers]);
        const snapshots: ProviderRuntimeSnapshot[] = [...listIds].map((id) => ({
          providerId: ProviderId.make(id),
          runtimeObservation: (fixture.providers as readonly string[]).includes(id)
            ? { state: "running" }
            : id === "lando" && "idle" in fixture
              ? { state: "idle" }
              : { state: "unobserved" },
          appliedPlans: [],
          services: id === "lando" ? services : [],
          volumes: [],
        }));
        const registry = makeRegistry(root, { listIds: [...listIds], snapshots });

        // When runtime discovery is merged with the retained inventory.
        const result = await Effect.runPromise(
          provideConfig(
            listServices({
              userDataRoot: root,
              userCacheRoot: root,
            }).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
          ),
        );

        // Then both machine output and the table report runtime state, not registry presence.
        expect(result.apps).toMatchObject([{ appId, status: fixture.status }]);
        expect(Schema.encodeSync(AppsListResultSchema)(result)).toEqual(result);
        expect(renderAppsListResult(result).trim().split("\n")[1]?.trim().split(/\s+/u)[1]).toBe(
          fixture.status,
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

for (const failure of ["unobserved runtime", "rejected discovery"] as const) {
  test(`returns unknown without failing when discovery has ${failure}`, async () => {
    // Given persisted state and an unavailable discovery transport.
    const root = await mkdtemp(join(tmpdir(), "lando-list-unreachable-"));
    try {
      await writeAppliedPlan(appliedPlansDirectory(root), {
        id: "retained",
        root,
        provider: "lando",
      });
      const registry = makeRegistry(root, {
        listIds: ["lando"],
        observeRuntime:
          failure === "unobserved runtime"
            ? Effect.succeed([
                {
                  providerId: ProviderId.make("lando"),
                  runtimeObservation: { state: "unobserved" },
                  appliedPlans: [],
                  services: [],
                  volumes: [],
                },
              ])
            : Effect.fail(
                new ProviderUnavailableError({
                  providerId: "lando",
                  operation: "list",
                  message: "unreachable test transport",
                  remediation: "Start the provider and retry.",
                }),
              ),
      });

      // When discovery cannot obtain runtime evidence.
      const result = await Effect.runPromise(
        provideConfig(
          listServices({
            userDataRoot: root,
            userCacheRoot: root,
          }).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
        ),
      );

      // Then inventory remains available with an explicit unknown status.
      expect(result.apps).toMatchObject([{ appId: "retained", status: "unknown" }]);
      expect(listSpec.bootstrap).toBe("minimal");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

const mixedStatusInventory = async (
  root: string,
  options: ListServicesOptions = {},
): Promise<{ readonly result: ListServicesResult; readonly discoveryCalls: number }> => {
  const canonicalRoot = await realpath(root);
  const landoDir = appliedPlansDirectory(root, "@lando/provider-lando");
  const dockerDir = appliedPlansDirectory(root, "@lando/provider-docker");
  await writeAppliedPlan(landoDir, { id: "alpha", root, provider: "lando" });
  await writeAppliedPlan(landoDir, { id: "bravo", root, provider: "lando" });
  await writeAppliedPlan(dockerDir, { id: "charlie", root, provider: "docker" });
  let discoveryCalls = 0;
  let observedCalls = 0;
  const landoId = ProviderId.make("lando");
  const dockerId = ProviderId.make("docker");
  const registry = makeRegistry(root, {
    listIds: ["lando", "docker"],
    observeRuntime: Effect.sync(() => {
      // observeHostInventory invokes observeRuntime once per provider; count distinct list invocations.
      observedCalls += 1;
      if (observedCalls % 2 === 1) discoveryCalls += 1;
      return [
        {
          providerId: landoId,
          runtimeObservation: { state: "running" },
          appliedPlans: [],
          services: [
            {
              app: AppId.make("alpha"),
              appRoot: AbsolutePath.make(root),
              service: ServiceName.make("web"),
              providerId: landoId,
              containerId: "ctr-alpha",
              status: "running",
              labels: { [LANDO_DATA_ROOT_LABEL]: canonicalRoot },
              publications: { status: "unknown" },
            },
          ],
          volumes: [],
        },
        {
          providerId: dockerId,
          runtimeObservation: { state: "unobserved" },
          appliedPlans: [],
          services: [],
          volumes: [],
        },
      ];
    }),
  });
  const result = await Effect.runPromise(
    provideConfig(
      listServices({
        userDataRoot: root,
        userCacheRoot: root,
        ...options,
      }).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
    ),
  );
  return { result, discoveryCalls };
};

test("filters mixed runtime statuses after a single discovery pass", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-list-status-filter-"));
  try {
    const unfiltered = await mixedStatusInventory(root);
    expect(unfiltered.discoveryCalls).toBe(1);
    expect(unfiltered.result.apps).toMatchObject([
      { appId: "alpha", status: "active" },
      { appId: "bravo", status: "stopped" },
      { appId: "charlie", status: "unknown" },
    ]);

    const active = await mixedStatusInventory(root, { status: ["active"] });
    expect(active.discoveryCalls).toBe(1);
    expect(active.result.apps).toMatchObject([{ appId: "alpha", status: "active" }]);
    expect(Schema.encodeSync(AppsListResultSchema)(active.result)).toEqual(active.result);
    expect(renderAppsListResult(active.result)).toContain("alpha");
    expect(renderAppsListResult(active.result)).not.toContain("bravo");
    expect(renderAppsListResult(active.result)).not.toContain("charlie");

    const stoppedAndUnknown = await mixedStatusInventory(root, { status: ["stopped", "unknown"] });
    expect(stoppedAndUnknown.discoveryCalls).toBe(1);
    expect(stoppedAndUnknown.result.apps.map((app) => app.appId)).toEqual(["bravo", "charlie"]);

    const none = await mixedStatusInventory(root, { status: [] });
    expect(none.discoveryCalls).toBe(1);
    expect(none.result.apps).toEqual([]);
    expect(renderAppsListResult(none.result, "table", undefined, { filtered: true })).toBe(
      "No Lando apps match the filters.",
    );
    expect(renderAppsListResult({ apps: [] })).toContain("No Lando apps applied on this host.");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("apps:list --status extractor accepts repeatable declared values only", () => {
  expect(appsListStatusFromInput(compiledCommandInputFromArgv("apps:list", []))).toBeUndefined();
  expect(appsListStatusFromInput(compiledCommandInputFromArgv("apps:list", ["--status", "active"]))).toEqual([
    "active",
  ]);
  expect(appsListStatusFromInput(compiledCommandInputFromArgv("apps:list", ["--status=stopped"]))).toEqual([
    "stopped",
  ]);
  expect(
    appsListStatusFromInput(
      compiledCommandInputFromArgv("apps:list", ["--status", "active", "--status", "unknown"]),
    ),
  ).toEqual(["active", "unknown"]);
  expect(() => appsListStatusFromInput({ flags: { status: ["running"] } })).toThrow(
    MalformedCliFlagValueError,
  );
  expect(() => appsListStatusFromInput({ flags: { status: ["active", "RUNNING"] } })).toThrow(
    MalformedCliFlagValueError,
  );
  try {
    appsListStatusFromInput({ flags: { status: ["running"] } });
    expect.unreachable("expected MalformedCliFlagValueError");
  } catch (error) {
    expect(error).toMatchObject({
      _tag: "MalformedCliFlagValueError",
      issue: "invalid_option",
      remediation: "Supply --status with one of: active, stopped, unknown.",
    });
    expect(JSON.stringify(error)).not.toContain("running");
  }
  expect(() => compiledCommandInputFromArgv("apps:list", ["--status", "running"])).toThrow(
    MalformedCliFlagValueError,
  );
  expect(() => compiledCommandInputFromArgv("apps:list", ["--status"])).toThrow(MalformedCliFlagValueError);
  expect(listSpec.flags?.status).toMatchObject({
    multiple: true,
    options: APPS_LIST_STATUSES,
  });
});

test("MCP apps:list rejects unknown --status values and advertises the enum", () => {
  const spec: LandoCommandSpec = listSpec;
  expect(deriveToolInputSchema(spec)).toMatchObject({
    properties: {
      flags: {
        properties: {
          status: {
            type: "array",
            items: { type: "string", enum: ["active", "stopped", "unknown"] },
          },
        },
      },
    },
  });
  expect(() => validateToolInput(spec, { flags: { status: ["running"] } })).toThrow(McpToolInputError);
  expect(() => validateToolInput(spec, { flags: { status: ["active", "RUNNING"] } })).toThrow(
    McpToolInputError,
  );
  try {
    validateToolInput(spec, { flags: { status: ["running"] } });
    expect.unreachable("expected McpToolInputError");
  } catch (error) {
    expect(error).toBeInstanceOf(McpToolInputError);
    expect(error).toMatchObject({
      _tag: "McpToolInputError",
      toolId: "apps:list",
      path: "flags.status",
    });
    expect((error as McpToolInputError).message).toContain("active, stopped, unknown");
    expect(JSON.stringify(error)).not.toContain("running");
  }
  expect(validateToolInput(spec, { flags: { status: ["active"] } }).flags.status).toEqual(["active"]);
});

test("documented --jq app-root path reads the real command envelope", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-list-status-jq-"));
  try {
    const { result } = await mixedStatusInventory(root, { status: ["active"] });
    const envelope = await Effect.runPromise(
      encodeCommandResult({
        command: "apps:list",
        resultSchema: AppsListResultSchema,
        outcome: { _tag: "success", value: result },
        redactor: identityRedactor,
      }),
    );
    const selected = await applyJqToRedactedJsonLine(
      envelope,
      '.result.apps[] | select(.appName=="alpha") | .appRoot',
    );
    expect(selected).toBe(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("warns only about a provider with recorded apps that could not be observed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-list-unobserved-"));
  try {
    const unavailable = (message: string) =>
      new ProviderUnavailableError({
        providerId: "test",
        operation: "observe",
        message,
        remediation: "Repair the provider.",
      });
    const run = async (input: {
      readonly recorded: boolean;
      readonly observed: boolean;
      readonly ownershipFails: boolean;
    }) => {
      const home = await mkdtemp(join(root, "case-"));
      if (input.recorded)
        await writeAppliedPlan(appliedPlansDirectory(home), { id: "app", root: home, provider: "lando" });
      const snapshot: ProviderRuntimeSnapshot = {
        providerId: ProviderId.make("lando"),
        runtimeObservation: { state: "running" },
        appliedPlans: [],
        services: [],
        volumes: [],
      };
      const registry = {
        ...makeRegistry(home, {
          observeRuntime: input.observed
            ? Effect.succeed([snapshot])
            : Effect.fail(unavailable("engine is silent")),
        }),
        hasRecordedOwnership: () =>
          input.ownershipFails ? Effect.fail(unavailable("records are unreadable")) : Effect.succeed(true),
      };
      const { warnings } = await Effect.runPromise(
        captureCommandWarnings(
          provideConfig(
            listServices({ userDataRoot: home, userCacheRoot: home }).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
              Effect.provide(Events.layerRuntime),
            ),
          ),
        ),
      );
      return warnings.map(({ code, message }) => ({ code, message }));
    };
    const silent = [{ code: "LANDO_PROVIDER_NOT_OBSERVED", message: "Provider lando: engine is silent" }];

    expect(await run({ recorded: true, observed: false, ownershipFails: false })).toEqual(silent);
    expect(await run({ recorded: true, observed: false, ownershipFails: true })).toEqual(silent);
    // The provider answered, so its apps are not unknown.
    expect(await run({ recorded: true, observed: true, ownershipFails: true })).toEqual([]);
    // Records without an app leave nothing listed as unknown.
    expect(await run({ recorded: false, observed: false, ownershipFails: false })).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
