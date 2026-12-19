import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortNumber,
  PortablePath,
  ServiceName,
  type ServicePlan,
  type VolumeCreationFact,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { testProviderPlan } from "./test-provider-plan.ts";

const service = ServiceName.make("web");
const destination = PortablePath.make("/var/lib/postgresql/data");
const store = "test-postgres-data";
const password = "fixture-password";
const web = testProviderPlan.services[service];
if (web === undefined) throw new TypeError("The fixture requires a web service.");
const { nonSqlCreds: _nonSqlCreds, sqlite: _sqlite, ...template } = web;
const connection = {
  family: "postgres",
  port: PortNumber.make(5432),
  creds: { user: "db_user", database: "app_db", password },
} satisfies NonNullable<ServicePlan["connection"]>;
const database = makeServicePlanFixture({
  ...template,
  mounts: [{ type: "volume", target: destination, store, readOnly: false }],
  connection,
  environment: { LANDO_DB_USER: "db_user", LANDO_DB_NAME: "app_db", LANDO_DB_PASSWORD: password },
});
const plan = makeAppPlanFixture({
  ...testProviderPlan,
  stores: [{ name: store, kind: "data", scope: "service" }],
  services: { [service]: database },
  primaryService: testProviderPlan.primaryService,
});
const target = { app: plan.id, service, plan };
type TestProvider = ReturnType<typeof makeTestRuntimeProvider>;

const worker = ServiceName.make("worker");
const sharedDestination = PortablePath.make("/shared");
const sharedStore = "shared-data";
const sharedPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [service]: makeServicePlanFixture({
      ...database,
      mounts: [
        { type: "volume", target: destination, store, readOnly: false },
        { type: "volume", target: sharedDestination, store: sharedStore, readOnly: false },
      ],
    }),
    [worker]: makeServicePlanFixture({
      ...database,
      name: worker,
      mounts: [{ type: "volume", target: sharedDestination, store: sharedStore, readOnly: false }],
    }),
  },
  stores: [
    { name: store, kind: "data", scope: "service" },
    { name: sharedStore, kind: "data", scope: "app" },
  ],
  primaryService: plan.primaryService,
});

const withPassword = (base: AppPlan, password: string): AppPlan =>
  makeAppPlanFixture({
    ...base,
    services: {
      [service]: makeServicePlanFixture({
        ...database,
        connection: { ...connection, creds: { ...connection.creds, password } },
        environment: { ...database.environment, LANDO_DB_PASSWORD: password },
      }),
    },
    primaryService: base.primaryService,
  });

const boundTo = Effect.fnUntraced(function* (provider: TestProvider, plan: AppPlan) {
  const target = { app: plan.id, service, plan };
  const { containerId } = yield* provider.inspect(target);
  const observe = provider.observeBoundVolume;
  if (containerId === undefined || observe === undefined)
    throw new TypeError("The fixture must support bound observation.");
  const bound = { ...target, expectedContainerId: containerId };
  const readVolume = () => observe(bound, destination);
  const volume = yield* readVolume();
  const login = (password: string) =>
    provider.exec(bound, {
      command: ["sh", "-ec", "psql ...\nprintf 'lando-matched\\n'"],
      env: {
        FAMILY: "postgres",
        PORT: "5432",
        USER_NAME: "db_user",
        DATABASE: "app_db",
        PASSWORD: password,
        ROOT_PASSWORD: "",
        ADMIN_PASSWORD: "",
      },
    });
  return { volume, readVolume, login };
});

test("the fixture rejects a stale container id when observing an attached volume", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        const observe = provider.observeBoundVolume;
        if (observe === undefined) throw new TypeError("The fixture cannot observe a bound volume.");
        yield* provider.apply(plan, { reconcile: false });
        const first = yield* provider.inspect(target);
        if (first.containerId === undefined) throw new TypeError("The fixture did not start a container.");
        yield* provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false });
        yield* provider.apply(plan, { reconcile: false });

        const stale = yield* Effect.flip(
          observe({ ...target, expectedContainerId: first.containerId }, destination),
        );
        expect(stale._tag).toBe("VolumeOperationError");
      }),
    ),
  );
});

test("the fixture does not attest to a changed password on the same data volume", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        yield* provider.apply(plan, { reconcile: false });
        yield* provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false });
        const changedPassword = "changed-password";
        const changedPlan = withPassword(plan, changedPassword);
        yield* provider.apply(changedPlan, { reconcile: false });
        const { login } = yield* boundTo(provider, changedPlan);
        expect((yield* login(password)).exitCode).toBe(0);
        expect((yield* login(changedPassword)).exitCode).toBe(1);
      }),
    ),
  );
});

test("a shared provider isolates service volumes with the same store name by app", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        const otherPassword = "other-app-password";
        const other = withPassword(
          {
            ...plan,
            id: AppId.make("other-app"),
            root: AbsolutePath.make("/tmp/other-app"),
          },
          otherPassword,
        );
        yield* provider.apply(plan, { reconcile: false });
        yield* provider.apply(other, { reconcile: false });

        const first = yield* boundTo(provider, plan);
        const second = yield* boundTo(provider, other);
        expect(second.volume.ref).toEqual({ app: other.id, store, scope: "service" });
        expect(second.volume.identity?.ownerRoot).toBe(other.root);
        expect(second.volume.instanceId).not.toBe(first.volume.instanceId);
        expect(second.volume.identity?.coordinationKey).not.toBe(first.volume.identity?.coordinationKey);
        expect(yield* provider.listVolumes({ app: other.id, store })).toEqual([second.volume]);
        expect((yield* provider.locateVolume(second.volume.ref)).identity).toEqual(second.volume.identity);
        expect((yield* first.login(password)).exitCode).toBe(0);
        expect((yield* first.login(otherPassword)).exitCode).toBe(1);
        expect((yield* second.login(otherPassword)).exitCode).toBe(0);
        expect((yield* second.login(password)).exitCode).toBe(1);
      }),
    ),
  );
});

test("public removal replaces a service volume generation and its initialized credentials", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        yield* provider.apply(plan, { reconcile: false });
        const first = yield* boundTo(provider, plan);
        const generation = first.volume.instanceId;
        if (generation === undefined) throw new TypeError("The fixture did not assign a volume generation.");
        yield* provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false });
        yield* provider.removeVolume(first.volume.ref, generation);
        expect(yield* provider.listVolumes({ app: plan.id, store, scope: "service" })).toEqual([]);
        expect(yield* provider.locateVolume(first.volume.ref)).toMatchObject({ presence: "absent" });

        const newPassword = "recreated-password";
        const changed = withPassword(plan, newPassword);
        yield* provider.apply(changed, { reconcile: false });
        const second = yield* boundTo(provider, changed);
        expect(second.volume.ref).toEqual(first.volume.ref);
        const recreatedGeneration = second.volume.instanceId;
        if (recreatedGeneration === undefined)
          throw new TypeError("The fixture did not recreate the volume.");
        expect(recreatedGeneration).not.toBe(generation);
        expect((yield* second.login(newPassword)).exitCode).toBe(0);
        expect((yield* second.login(password)).exitCode).toBe(1);
        // An omitted ref scope addresses app storage, not service storage.
        yield* provider.removeVolume({ app: plan.id, store }, recreatedGeneration);
        expect(yield* provider.removeVolume(first.volume.ref, generation)).toEqual({
          outcome: "changed",
        });
        expect(yield* provider.listVolumes({ app: plan.id, store, scope: "service" })).toEqual([
          second.volume,
        ]);
      }),
    ),
  );
});

test("apply reports each new data volume once and shares an app-scoped store", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        const facts: VolumeCreationFact[] = [];
        const first = yield* provider.apply(sharedPlan, {
          reconcile: false,
          onVolumeCreated: (fact) => Effect.sync(() => void facts.push(fact)),
        });
        expect(facts.map((fact) => fact.nativeName)).toEqual([store, sharedStore]);
        expect(first.createdVolumes).toEqual(facts);
        expect(new Set(facts.map((fact) => fact.generation)).size).toBe(2);
        expect(facts.every((fact) => fact.ownerRoot === sharedPlan.root)).toBe(true);
        const shared = yield* provider.listVolumes({ app: sharedPlan.id, store: sharedStore });
        expect(shared).toHaveLength(1);

        const observe = provider.observeBoundVolume;
        if (observe === undefined) throw new TypeError("The fixture cannot observe a bound volume.");
        const webContainer = yield* provider.inspect({ app: sharedPlan.id, service, plan: sharedPlan });
        const workerContainer = yield* provider.inspect({
          app: sharedPlan.id,
          service: worker,
          plan: sharedPlan,
        });
        if (webContainer.containerId === undefined || workerContainer.containerId === undefined)
          throw new TypeError("The fixture did not start both containers.");
        const webShared = yield* observe(
          { app: sharedPlan.id, service, plan: sharedPlan, expectedContainerId: webContainer.containerId },
          sharedDestination,
        );
        const workerShared = yield* observe(
          {
            app: sharedPlan.id,
            service: worker,
            plan: sharedPlan,
            expectedContainerId: workerContainer.containerId,
          },
          sharedDestination,
        );
        expect(workerShared.identity).toEqual(webShared.identity);

        const again: VolumeCreationFact[] = [];
        const second = yield* provider.apply(sharedPlan, {
          reconcile: false,
          onVolumeCreated: (fact) => Effect.sync(() => void again.push(fact)),
        });
        expect(again).toEqual([]);
        expect(second.createdVolumes).toEqual([]);
      }),
    ),
  );
});

test("an injected labeler stamps the labels locate and list report", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider({
          volumeLabels: (_plan, created, generation) => ({
            "test.store": created.name,
            "test.generation": generation,
          }),
        });
        yield* provider.apply(plan, { reconcile: false });
        const volumes = yield* provider.listVolumes({ app: plan.id, store });
        const volume = volumes[0];
        if (volume?.instanceId === undefined)
          throw new TypeError("The fixture did not assign a volume generation.");
        const expected = {
          "test.store": store,
          "test.generation": volume.instanceId,
        };
        expect(volume.labels).toEqual(expected);
        expect(yield* provider.locateVolume(volume.ref)).toMatchObject({ labels: expected });
      }),
    ),
  );
});

test("removing a mounted volume fails until its container is removed", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        yield* provider.apply(plan, { reconcile: false });
        const volumes = yield* provider.listVolumes({ app: plan.id, store });
        const volume = volumes[0];
        if (volume?.instanceId === undefined)
          throw new TypeError("The fixture did not assign a volume generation.");
        const { containerId } = yield* provider.inspect(target);
        if (containerId === undefined) throw new TypeError("The fixture did not start a container.");
        yield* provider.bringDown({ app: plan.id, plan }, { containers: "stop" });
        expect(yield* provider.removeVolume(volume.ref, volume.instanceId)).toEqual({
          outcome: "in-use",
          holders: [{ id: containerId, name: "lando-myapp--web" }],
        });
        expect(yield* provider.listVolumes({ app: plan.id, store })).toEqual([volume]);
        yield* provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false });
        yield* provider.removeVolume(volume.ref, volume.instanceId);
        expect(yield* provider.listVolumes({ app: plan.id, store })).toEqual([]);
      }),
    ),
  );
});

test("bring-down reports the data volumes it purged", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        yield* provider.apply(sharedPlan, { reconcile: false });
        const outcome = yield* provider.bringDown(
          { app: sharedPlan.id, plan: sharedPlan },
          { containers: "remove", volumes: true },
        );
        expect(outcome).toMatchObject({ kind: "removed", volumesRemoved: { data: 2, cache: 0 } });
        expect(yield* provider.listVolumes({ app: sharedPlan.id })).toEqual([]);
      }),
    ),
  );
});

test("a failing creation recorder leaves the stores after it uncreated", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        const recorderFailure = new ProviderUnavailableError({
          providerId: "lando",
          operation: "apply",
          message: "creation recorder failed",
          remediation: "Retry the start.",
        });
        const exit = yield* Effect.exit(
          provider.apply(sharedPlan, {
            reconcile: false,
            onVolumeCreated: (fact) =>
              fact.nativeName === store ? Effect.fail(recorderFailure) : Effect.void,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const volumes = yield* provider.listVolumes({ app: sharedPlan.id });
        expect(volumes.map((volume) => volume.ref.store)).toEqual([store]);
      }),
    ),
  );
});

test("a container mounting the volume through a subpath still blocks its removal", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const provider = makeTestRuntimeProvider();
        const subpathPlan = makeAppPlanFixture({
          ...plan,
          services: {
            [service]: makeServicePlanFixture({
              ...database,
              mounts: [
                {
                  type: "volume" as const,
                  target: destination,
                  store,
                  readOnly: false,
                  subpath: PortablePath.make("nested"),
                },
              ],
            }),
          },
          primaryService: plan.primaryService,
        });
        yield* provider.apply(subpathPlan, { reconcile: false });
        const located = yield* provider.locateVolume({ app: subpathPlan.id, store, scope: "service" });
        const generation = located.identity?.generation;
        if (generation === undefined) throw new TypeError("The fixture did not create the store.");
        expect(
          yield* provider.removeVolume({ app: subpathPlan.id, store, scope: "service" }, generation),
        ).toMatchObject({ outcome: "in-use" });
        const container = yield* provider.inspect({ app: subpathPlan.id, service, plan: subpathPlan });
        yield* provider.bringDownObserved(container, "remove");
        expect(
          yield* provider.removeVolume({ app: subpathPlan.id, store, scope: "service" }, generation),
        ).toEqual({ outcome: "removed" });
        expect(
          (yield* provider.locateVolume({ app: subpathPlan.id, store, scope: "service" })).presence,
        ).toBe("absent");
      }),
    ),
  );
});
