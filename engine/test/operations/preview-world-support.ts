import { SERVICE_LABEL } from "@lando/container-runtime/labels";
import { bringUp, previewBringUp } from "@lando/container-runtime/podman/bring-up";
import { fixtureHelperOptions } from "@lando/container-runtime/testing/exec-supervision";
import { type Seed, seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import type { PreviewAppOptions } from "@lando/sdk/app";
import { type AppPlan, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type {
  ApplyOptions,
  PathsService,
  RouterService,
  RuntimeProviderShape,
  SecretStoreShape,
  ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { previewAppChanges } from "../../src/operations/preview-changes.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import type { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { makeEnvSecretStore } from "../../src/services/secret-store.ts";
import { web as fixtureWeb, makeHarness, plan } from "./start-progress-topology-support.ts";

export const service = (name: string, overrides: Partial<ServicePlan> = {}) =>
  makeServicePlanFixture({
    ...fixtureWeb,
    name: ServiceName.make(name),
    artifact: { kind: "ref", ref: "fixture" },
    command: ["serve"],
    endpoints: [],
    ...overrides,
  });
export const web = service("web");
export const db = service("db");
export const appWith = (
  services: ReadonlyArray<ServicePlan>,
  stores: AppPlan["stores"] = [],
  overrides: Partial<AppPlan> = {},
): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((planned) => [planned.name, planned])),
    primaryService: undefined,
    stores,
    ...overrides,
  });

const operations = { start: startApp, restart: restartApp, rebuild: rebuildApp };
/** One fake engine that both the preview and the real operation see. */
export const makeWorld = (
  planned: AppPlan,
  options: {
    readonly seeds?: ReadonlyArray<Seed>;
    readonly applied?: AppPlan;
    readonly secretStore?: SecretStoreShape;
    readonly provider?: Partial<RuntimeProviderShape>;
    readonly canPreview?: false;
    /** Runs after a successful apply, where a provider records the plan. */
    readonly onApplied?: (plan: AppPlan, options: ApplyOptions) => Promise<void>;
    readonly layer?: Layer.Layer<CertificateAuthorityResolver | PathsService> | Layer.Layer<never>;
    readonly router?: Layer.Layer<RouterService>;
    readonly records?: Pick<
      NonNullable<Parameters<typeof makeHarness>[0]>,
      | "appliedPlans"
      | "dataMoverLayer"
      | "exec"
      | "inspect"
      | "locateVolume"
      | "resourceOwnership"
      | "resolveAppliedPlan"
      | "stateStore"
    >;
    /** Images are acquired and built by the real build phase. */
    readonly builds?: true;
    /** The provider does not say what became of each container, so Lando checks no database login. */
    readonly reportsServices?: false;
  } = {},
) => {
  const applied = options.applied;
  const { api, engine } = seededEngine(applied ?? planned, options.seeds ?? []);
  engine.assets.images.set("fixture", { Id: "sha256:image", Size: 1, Config: { Labels: {} } });
  const ctx = { providerId: "lando", remediation: "Retry.", env: {} };
  let reported: Awaited<ReturnType<typeof realReport>>["services"];
  const realReport = (applyPlan: AppPlan, applyOptions: ApplyOptions) =>
    Effect.runPromise(
      bringUp(applyPlan, {
        ...fixtureHelperOptions,
        ...applyOptions,
        api,
        ctx,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
      }),
    );
  const observe = (): ReadonlyArray<ServiceRuntimeInfo> =>
    [...engine.containers.entries.values()].map((container) => ({
      app: planned.id,
      appRoot: planned.root,
      service: ServiceName.make(container.config.Labels?.[SERVICE_LABEL] ?? "unknown"),
      providerId: planned.provider,
      containerId: container.id,
      status: container.status,
      labels: container.config.Labels ?? {},
      publications: { status: "unknown" },
    }));
  const halt = (disposition: "stop" | "remove", id?: string) => {
    for (const container of [...engine.containers.entries.values()]) {
      if (id !== undefined && container.id !== id) continue;
      if (disposition === "remove") engine.containers.remove(container.name);
      else if (container.status === "running") container.status = "exited";
    }
  };
  const previewApply: NonNullable<RuntimeProviderShape["previewApply"]> = (
    previewed,
    { reconcile, ...rest },
  ) =>
    previewBringUp(
      previewed,
      {
        ...fixtureHelperOptions,
        api,
        ctx,
        reconcile,
        platform: "linux",
        probeBind: () => Effect.succeed({ kind: "success" }),
        ...(applied === undefined ? {} : { applied }),
      },
      rest,
    );
  const store = options.secretStore;
  const harness = makeHarness({
    plannedApp: planned,
    providerCanInspectFileSync: false,
    providerCanPrepareFileSync: false,
    ...(applied === undefined ? { appliedPlans: [] } : { resolveAppliedPlan: () => Effect.succeed(applied) }),
    ...options.records,
    secretStore: store ?? makeEnvSecretStore({ env: { LANDO_SECRET_SET: "hunter2" } }),
    apply: (applyPlan, applyOptions) =>
      Effect.promise(async () => {
        const result = await realReport(applyPlan, applyOptions);
        reported = result.services;
        await options.onApplied?.(applyPlan, applyOptions);
        const { services: _services, ...unreported } = result;
        return options.reportsServices === false ? unreported : result;
      }),
    providerOverrides: {
      getStatus: Effect.succeed({ state: "running" }),
      pullArtifact: ({ ref }) => Effect.succeed({ providerId: planned.provider, ref }),
      list: () => Effect.sync(observe),
      bringDown: (_target, { containers }) =>
        Effect.sync(() => {
          halt(containers);
          return containers === "stop"
            ? { kind: "stopped" as const, containers: [] }
            : { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
      bringDownObserved: (observed, containers) =>
        Effect.sync(() => {
          halt(containers, observed.containerId);
          return {
            service: observed.service,
            action: containers === "stop" ? ("stopped" as const) : ("removed" as const),
          };
        }),
      ...(options.canPreview === false ? {} : { previewApply }),
      ...options.provider,
    },
  });
  const appTarget = {
    plan: planned,
    root: planned.root,
    app: { kind: "user" as const, id: planned.id, root: planned.root },
  };
  const layer =
    options.builds === true ? BuildOrchestrator.layer.pipe(Layer.provideMerge(harness.layer)) : harness.layer;
  /** Runs the real operation and keeps its failure. */
  const attempt = ({ operation, services, reconcile }: PreviewAppOptions) =>
    Effect.runPromise(
      Effect.result(
        operations[operation](
          {
            ...(services === undefined ? {} : { services }),
            ...(reconcile === undefined ? {} : { reconcile }),
          },
          appTarget,
        ),
      ).pipe(Effect.provide(layer)),
    );
  return {
    engine,
    harness,
    layer,
    attempt,
    preview: (request: PreviewAppOptions) =>
      Effect.runPromise(
        Effect.result(previewAppChanges(request, appTarget)).pipe(
          Effect.provide(
            Layer.mergeAll(harness.layer, options.layer ?? Layer.empty, options.router ?? Layer.empty),
          ),
        ),
      ),
    run: async (request: PreviewAppOptions) => ({
      result: Result.getOrThrow(await attempt(request)),
      services: reported,
    }),
  };
};
