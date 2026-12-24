import { expect, test } from "bun:test";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { ROLE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import type { StorageResetRequest } from "@lando/sdk/schema";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
  appliedPlanRecord,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, matchesListFilter } from "@lando/sdk/test";
import { Effect } from "effect";
import { withStorageResetActivation } from "../../src/operations/app-activation.ts";
import { previewAppStorageReset } from "../../src/operations/storage-reset-app.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

// Admission for a storage reset: content approval, the volume proof, and holder evidence all run
// under the app lock before anything stops. Every refusal here must leave the app untouched.

const dbName = ServiceName.make("db");
const workerName = ServiceName.make("worker");
const dbStore = "app-data";
const generation = "reset-generation";

const placedAt = (store: string, target: string): ServicePlan["mounts"][number] => ({
  type: "volume",
  store,
  target: PortablePath.make(target),
  readOnly: false,
  origin: "service",
});

const service = (name: ServiceName, mounts: ServicePlan["mounts"]): ServicePlan =>
  makeServicePlanFixture({ ...web, name, endpoints: [], mounts });

const db: ServicePlan = makeServicePlanFixture({
  ...service(dbName, [placedAt(dbStore, "/var/lib/db")]),
  dependsOn: [{ service: workerName, condition: "service_started", required: true }],
});
const worker = service(workerName, []);
const store = { name: dbStore, scope: "service", kind: "data" } as const;

const row = (
  desired: AppPlan,
  name: ServiceName,
  labels?: Readonly<Record<string, string>>,
): ServiceRuntimeInfo => ({
  app: desired.id,
  appRoot: planAppIdentity(desired).appRoot,
  service: name,
  providerId: desired.provider,
  containerId: `cid-${name}`,
  status: "running",
  publications: { status: "unknown" },
  labels: { ...containerOwnershipLabels(desired, name), ...labels },
});

type Observed = "provable" | "foreign" | "unlabelled" | "absent";
type Sibling =
  | "clear"
  | "applied-mount"
  | "possible-applied-mount"
  | "create-config-drift"
  | "unrecorded"
  | "role";

const setup = (
  options: {
    readonly observed?: Observed;
    readonly sibling?: Sibling;
    readonly resetRequest?: StorageResetRequest;
  } = {},
) => {
  const observed = options.observed ?? "provable";
  const sibling = options.sibling ?? "clear";
  const desired: AppPlan = makeAppPlanFixture({
    ...plan,
    services: { [dbName]: db, [workerName]: worker },
    stores: [store],
    primaryService: plan.primaryService,
  });
  let appliedWorker = worker;
  if (sibling === "applied-mount" || sibling === "possible-applied-mount")
    appliedWorker = { ...worker, mounts: [placedAt(dbStore, "/data")] };
  if (sibling === "create-config-drift") appliedWorker = { ...worker, command: ["previous-worker"] };
  const appliedRecord = appliedPlanRecord({
    ...desired,
    services:
      sibling === "unrecorded" || sibling === "role"
        ? { [dbName]: db }
        : { [dbName]: db, [workerName]: appliedWorker },
  });
  const foreign: AppPlan = makeAppPlanFixture({
    ...desired,
    id: AppId.make("foreign-app"),
    identity: {
      appRoot: AbsolutePath.make("/foreign-app"),
      ownerKey: appIdentityKey("owner", "/foreign-app"),
    },
    primaryService: desired.primaryService,
  });
  const calls: string[] = [];
  const mutations: string[] = [];
  const resolveStore = (name: string) =>
    [...desired.stores, ...appliedRecord.stores].find((entry) => entry.name === name) ?? store;
  const coordinationKey = (ref: { readonly app: string; readonly store: string }) =>
    `volume:${ref.app}:${ref.store}`;
  const locatorFor = (ref: { readonly app: string; readonly store: string }) =>
    observed === "absent"
      ? { coordinationKey: coordinationKey(ref), nativeName: ref.store, presence: "absent" as const }
      : {
          coordinationKey: coordinationKey(ref),
          nativeName: ref.store,
          presence: "present" as const,
          ...(observed === "unlabelled"
            ? {}
            : {
                labels: {
                  ...volumeCreationLabels(
                    observed === "foreign" ? foreign : desired,
                    resolveStore(ref.store),
                  ),
                  [VOLUME_INSTANCE_LABEL]: generation,
                },
              }),
          identity: {
            coordinationKey: coordinationKey(ref),
            nativeName: ref.store,
            generation,
            ownerRoot: planAppIdentity(desired).appRoot,
            origin: "created" as const,
          },
        };
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [appliedRecord],
    resolveAppliedPlan: () => Effect.succeed(appliedRecord),
    locateVolume: (ref) =>
      Effect.sync(() => {
        calls.push(`locate:${ref.store}`);
        return locatorFor(ref);
      }),
    providerOverrides: {
      ...(sibling === "applied-mount"
        ? { volumeHolders: () => Effect.succeed([{ id: "cid-worker", name: "worker" }]) }
        : {}),
      list: (filter) =>
        Effect.sync(() => {
          calls.push("list");
          if (!matchesListFilter(filter, { app: desired.id })) return [];
          return [
            row(desired, dbName),
            sibling === "role"
              ? row(desired, workerName, { [ROLE_LABEL]: "helper" })
              : row(desired, workerName),
          ];
        }),
    },
    onApply: () => {
      calls.push("apply");
      mutations.push("apply");
    },
    onStop: () => {
      calls.push("stop");
      mutations.push("stop");
    },
    onDestroy: () => {
      calls.push("destroy");
      mutations.push("destroy");
    },
  });
  const target = {
    app: { kind: "user" as const, id: desired.id, root: desired.root },
    root: desired.root,
    plan: desired,
  };
  const request = {
    operation: "start" as const,
    target,
    services: [dbName] as const,
    signal: undefined,
    noSnapshot: undefined,
    managed: undefined,
    resetStorage: options.resetRequest ?? { scope: { kind: "service" as const } },
  };
  const run = (resetRequest: StorageResetRequest = request.resetStorage) =>
    withStorageResetActivation({ ...request, resetStorage: resetRequest }, (admission) =>
      Effect.succeed(admission.storageReset),
    ).pipe(Effect.provide(harness.layer));
  const ref = { app: planDataId(desired), store: dbStore, scope: "service" as const };
  return { ...harness, desired, target, calls, mutations, run, ref };
};

test("selection-required refuses a reset with no named service", async () => {
  const fixture = setup();
  // An untyped caller can supply an empty array despite the API's nonempty tuple.
  const services: [ServiceName] = [dbName];
  services.pop();
  const empty = withStorageResetActivation(
    {
      operation: "start",
      target: fixture.target,
      services,
      signal: undefined,
      managed: undefined,
      resetStorage: { scope: { kind: "service" } },
    },
    () => Effect.void,
  ).pipe(Effect.provide(fixture.layer));
  const error = await Effect.runPromise(Effect.flip(empty));
  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-required" });
  expect(fixture.calls).toEqual([]);
});

test("an approved selection that differs in stores refuses before any provider call", async () => {
  const fixture = setup({
    resetRequest: { scope: { kind: "service" }, approved: { stores: ["other-data"], holders: [dbName] } },
  });
  const error = await Effect.runPromise(Effect.flip(fixture.run()));
  expect(error).toMatchObject({
    _tag: "ServiceStorageResetError",
    reason: "selection-changed",
    stores: [dbStore],
    holders: ["db"],
  });
  expect(fixture.calls).toEqual([]);
  expect(fixture.mutations).toEqual([]);
});

test("approval must include the named holder, not only unnamed holders", async () => {
  const fixture = setup({
    resetRequest: { scope: { kind: "service" }, approved: { stores: [dbStore], holders: [] } },
  });
  const error = await Effect.runPromise(Effect.flip(fixture.run()));
  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-changed" });
  expect(fixture.calls).toEqual([]);
});

test("a matching approval admits the same selection the preview showed", async () => {
  const fixture = setup();
  const preview = await Effect.runPromise(
    previewAppStorageReset({ services: [dbName], scope: { kind: "service" } }, fixture.target).pipe(
      Effect.provide(fixture.layer),
    ),
  );
  // The reviewer approves exactly what the preview reported.
  const admitted = await Effect.runPromise(
    fixture.run({
      scope: { kind: "service" },
      approved: {
        stores: preview.reset.map((entry) => entry.store.name),
        holders: preview.holders,
      },
    }),
  );
  expect(preview).toMatchObject({ app: fixture.target.plan.name, ...admitted.selection });
  expect(admitted.proven).toEqual([
    { store: dbStore, ref: fixture.ref, previous: { kind: "present", generation } },
  ]);
});

test("a prerequisite with create-config drift is in start scope, not holder approval", async () => {
  const fixture = setup({ sibling: "create-config-drift" });
  const admitted = await Effect.runPromise(
    fixture.run({ scope: { kind: "service" }, approved: { stores: [dbStore], holders: [dbName] } }),
  );
  expect(admitted.selection.holders).toEqual([dbName]);
  expect(admitted.selection.recreated).toEqual([]);
  expect(admitted.selection.startScope.services).toContain(workerName);
});

test("a volume whose labels name another app refuses as unproven before any stop", async () => {
  const fixture = setup({ observed: "foreign" });
  const error = await Effect.runPromise(Effect.flip(fixture.run()));
  expect(error).toMatchObject({
    _tag: "ServiceStorageResetError",
    reason: "unproven-volume",
    store: dbStore,
    service: "db",
    target: "/var/lib/db",
  });
  expect(fixture.mutations).toEqual([]);
});

test("a volume without ownership labels refuses as unproven", async () => {
  const fixture = setup({ observed: "unlabelled" });
  const error = await Effect.runPromise(Effect.flip(fixture.run()));
  expect(error).toMatchObject({
    _tag: "ServiceStorageResetError",
    reason: "unproven-volume",
    store: dbStore,
  });
  expect(fixture.mutations).toEqual([]);
});

test("an explicitly absent volume is proven with nothing to delete", async () => {
  const fixture = setup({ observed: "absent" });
  const admitted = await Effect.runPromise(fixture.run());
  expect(admitted.proven).toEqual([{ store: dbStore, ref: fixture.ref, previous: { kind: "absent" } }]);
  expect(fixture.mutations).toEqual([]);
});

test.each(["applied-mount", "possible-applied-mount"] as const)(
  "refuses an unapproved prerequisite that still may hold the reset store: %s",
  async (sibling) => {
    const fixture = setup({ sibling });
    const error = await Effect.runPromise(
      Effect.flip(
        fixture.run({ scope: { kind: "service" }, approved: { stores: [dbStore], holders: [dbName] } }),
      ),
    );
    expect(error).toMatchObject({
      _tag: "ServiceStorageResetError",
      reason: "unexpected-holder",
      stores: [dbStore],
      holders: ["worker"],
    });
    expect(fixture.mutations).toEqual([]);
    expect(error.remediation).toContain("`lando start`");
  },
);

test("a container of a service the applied plan does not record refuses as an unexpected holder", async () => {
  const fixture = setup({ sibling: "unrecorded" });
  const error = await Effect.runPromise(Effect.flip(fixture.run()));
  expect(error).toMatchObject({
    _tag: "ServiceStorageResetError",
    reason: "unexpected-holder",
    holders: ["worker"],
  });
  expect(fixture.mutations).toEqual([]);
});

test("a role-labelled helper row is not a service holder", async () => {
  const fixture = setup({ sibling: "role" });
  const admitted = await Effect.runPromise(fixture.run());
  expect(admitted.selection.holders).toEqual([dbName]);
  expect(fixture.mutations).toEqual([]);
});
