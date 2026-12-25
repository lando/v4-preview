import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import type { ResetStorageOptions } from "@lando/sdk/app";
import {
  type AppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  type VolumeMountPlan,
  appliedPlanRecord,
  planDataId,
} from "@lando/sdk/schema";
import {
  type AppliedStateFixture,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
} from "@lando/sdk/test";
import { Effect } from "effect";
import { previewAppStorageReset, resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

export const db = ServiceName.make("db");
export const queue = ServiceName.make("queue");
export const dbStore = "db-data";
export const webStore = "web-data";
export const queueStore = "queue-data";
export const volumeMount = (store: string, target: string): VolumeMountPlan => ({
  type: "volume",
  store,
  target: PortablePath.make(target),
  readOnly: false,
  origin: "service",
});
export const database: ServicePlan = makeServicePlanFixture({
  ...web,
  name: db,
  endpoints: [],
  mounts: [volumeMount(dbStore, "/var/lib/mysql")],
  dependsOn: [{ service: queue, condition: "service_started", required: true }],
});
export const prerequisite: ServicePlan = makeServicePlanFixture({
  ...web,
  name: queue,
  endpoints: [],
  mounts: [volumeMount(queueStore, "/data")],
});
export const desired: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [db]: database,
    [queue]: prerequisite,
    [web.name]: makeServicePlanFixture({ ...web, mounts: [volumeMount(webStore, "/data")] }),
  },
  stores: [dbStore, webStore, queueStore].map((name) => ({ name, scope: "service", kind: "data" })),
  primaryService: plan.primaryService,
});
export const target = {
  plan: desired,
  root: desired.root,
  app: { kind: "user" as const, id: desired.id, root: desired.root },
};
export const container = (service: ServiceName) => ({ app: desired.id, service });
export const volume = (store: string) => ({ app: planDataId(desired), store, scope: "service" as const });
export const resetDb = { services: [db], scope: { kind: "service" } } as const;
export const resetProvider = () =>
  makeTestRuntimeProvider({
    volumeLabels: (app, store, generation) => ({
      ...volumeCreationLabels(app, store),
      [VOLUME_INSTANCE_LABEL]: generation,
    }),
  });

export const fixture = (
  options: {
    readonly wanted?: AppPlan;
    readonly prior?: AppPlan | null;
    readonly provider?: ReturnType<typeof resetProvider>;
    readonly harness?: Omit<NonNullable<Parameters<typeof makeHarness>[0]>, keyof AppliedStateFixture>;
  } = {},
) => {
  const wanted = options.wanted ?? desired;
  const prior = options.prior === undefined ? wanted : options.prior;
  const resolvedTarget = { ...target, plan: wanted };
  const provider = options.provider ?? resetProvider();
  const appliedWithReconcile: boolean[] = [];
  const applied = prior === null ? undefined : appliedPlanRecord(prior);
  const { providerOverrides, ...harness } = options.harness ?? {};
  const { layer, events } = makeHarness({
    plannedApp: wanted,
    appliedPlans: applied === undefined ? [] : [applied],
    resolveAppliedPlan: () => Effect.succeed(applied),
    apply: (plan, options) => {
      if (plan.id === desired.id) appliedWithReconcile.push(options.reconcile);
      return provider.apply(plan, options);
    },
    inspect: provider.inspect,
    locateVolume: provider.locateVolume,
    ...harness,
    providerOverrides: {
      list: provider.list,
      bringDownObserved: provider.bringDownObserved,
      volumeHolders: provider.volumeHolders,
      removeVolume: provider.removeVolume,
      ...providerOverrides,
    },
  });
  const seed = () => Effect.runPromise(Effect.scoped(provider.apply(prior ?? wanted, { reconcile: false })));
  const reset = (request: ResetStorageOptions = resetDb) =>
    Effect.runPromise(resetAppStorage(request, resolvedTarget).pipe(Effect.provide(layer)));
  const refuse = (request: ResetStorageOptions = resetDb) =>
    Effect.runPromise(Effect.flip(resetAppStorage(request, resolvedTarget).pipe(Effect.provide(layer))));
  const preview = (request: ResetStorageOptions = resetDb) =>
    Effect.runPromise(previewAppStorageReset(request, resolvedTarget).pipe(Effect.provide(layer)));
  const inspect = (name: ServiceName) => Effect.runPromise(provider.inspect(container(name)));
  const generation = (store: string) =>
    Effect.runPromise(provider.locateVolume(volume(store))).then(({ identity }) => identity?.generation);
  const generations = () => Promise.all([dbStore, webStore, queueStore].map(generation));
  const resources = () => Promise.all([generations(), Promise.all([db, queue, web.name].map(inspect))]);
  return {
    provider,
    layer,
    events,
    seed,
    reset,
    refuse,
    preview,
    inspect,
    generation,
    generations,
    resources,
    appliedWithReconcile,
    target: resolvedTarget,
  };
};
