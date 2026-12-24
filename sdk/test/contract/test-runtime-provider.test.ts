import { expect, test } from "bun:test";
import {
  HealthcheckTargetUnsupportedError,
  ServiceNotFoundError,
  ServiceStartError,
} from "@lando/sdk/errors";
import { AbsolutePath, AppId, HealthcheckPlan, ServiceName } from "@lando/sdk/schema";
import { makeTestRuntimeProvider, runProviderContract, runProviderDataPlaneContract } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { testProviderPlan as plan } from "./test-provider-plan.ts";

const target = { app: plan.id, service: ServiceName.make("web") };
const apply = (provider: ReturnType<typeof makeTestRuntimeProvider>) =>
  provider.apply(plan, { reconcile: true });

test("built artifact listing requires every label and removal updates the listing", async () => {
  const provider = makeTestRuntimeProvider();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const request = {
          app: plan.id,
          service: target.service,
          plan,
          buildKey: "built",
          ref: "built",
          labels: { store: "a", owner: "web" },
        };
        const artifact = yield* provider.buildArtifact(request);
        yield* provider.buildArtifact({ ...request, ref: "other", labels: { store: "a", owner: "other" } });
        const listed = yield* provider.listArtifacts({ labels: { store: "a", owner: "web" } });
        const removed = yield* provider.removeArtifact({
          providerId: artifact.providerId,
          ref: artifact.ref,
          pruneParents: false,
        });
        const remaining = yield* provider.listArtifacts({ labels: { store: "a" } });
        return { listed, removed, remaining };
      }),
    ),
  );
  expect(result).toEqual({
    listed: [{ id: "built", refs: ["built"] }],
    removed: { kind: "removed" },
    remaining: [{ id: "other", refs: ["other"] }],
  });
});

test("the in-memory provider conforms to lifecycle and data-plane contracts", async () => {
  await Effect.runPromise(runProviderContract(makeTestRuntimeProvider()));
  await Effect.runPromise(
    runProviderDataPlaneContract({ factory: () => Effect.succeed(makeTestRuntimeProvider()) }),
  );
});

test("the lifecycle suite does not provision storage on a provider without persistent storage", async () => {
  const provider = makeTestRuntimeProvider();
  await Effect.runPromise(
    runProviderContract({
      ...provider,
      capabilities: { ...provider.capabilities, persistentStorage: false },
      apply: (plan, options) =>
        plan.stores.length === 0
          ? provider.apply(plan, options)
          : Effect.die(new Error("persistent stores are unsupported")),
    }),
  );
});

test("the lifecycle suite does not park services on a provider without parked services", async () => {
  const provider = makeTestRuntimeProvider();
  await Effect.runPromise(
    runProviderContract({
      ...provider,
      capabilities: { ...provider.capabilities, parkedServices: false },
      apply: (plan, options) =>
        Object.values(plan.services).some((service) => service.parked === true)
          ? Effect.die(new Error("parked services are unsupported"))
          : provider.apply(plan, options),
    }),
  );
});

test("the provider contract rejects a runtime that advertises parking but runs the service's program", async () => {
  const provider = makeTestRuntimeProvider();
  const error = await Effect.runPromise(
    Effect.flip(
      runProviderContract({
        ...provider,
        apply: (plan, options) =>
          provider.apply(
            {
              ...plan,
              services: Object.fromEntries(
                Object.entries(plan.services).map(([name, { parked: _parked, ...service }]) => [
                  name,
                  service,
                ]),
              ),
            },
            options,
          ),
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "ContractFailure",
    assertion: "a parked service is observed running and parked",
  });
});

test("the provider contract rejects a listing that mixes a scratch app with the user app of its id", async () => {
  const provider = makeTestRuntimeProvider();
  const error = await Effect.runPromise(
    Effect.flip(
      runProviderContract({
        ...provider,
        list: (filter) =>
          provider
            .list({})
            .pipe(
              Effect.map((rows) => rows.filter((row) => filter.app === undefined || row.app === filter.app)),
            ),
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "ContractFailure",
    assertion: "list reports only the user app's containers",
  });
});

test("the provider contract rejects a runtime that advertises but ignores the continuation", async () => {
  const provider = makeTestRuntimeProvider();
  const error = await Effect.runPromise(
    Effect.flip(
      runProviderContract({
        ...provider,
        apply: (plan, { continueHealthyDependency: _ignored, ...options }) => provider.apply(plan, options),
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "ContractFailure",
    assertion: "required healthy dependency continuation blocks apply",
  });
});

test("the in-memory provider runs the continuation with the dependency running and consumer absent", async () => {
  const provider = makeTestRuntimeProvider();
  const web = plan.services[target.service];
  if (web === undefined) throw new TypeError("fixture requires web");
  const db = ServiceName.make("db");
  const readiness = Schema.decodeUnknownSync(HealthcheckPlan)({
    kind: "command",
    command: ["true"],
    intervalSeconds: 0,
    timeoutSeconds: 1,
    retries: 1,
  });
  const dependentPlan = {
    ...plan,
    services: {
      [web.name]: {
        ...web,
        dependsOn: [{ service: db, condition: "service_healthy", required: true }],
      },
      [db]: { ...web, name: db, readiness },
    },
  } as const;
  const error = await Effect.runPromise(
    Effect.scoped(
      Effect.flip(
        provider.apply(dependentPlan, {
          reconcile: false,
          executeReadinessAttempt: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
          continueHealthyDependency: ({ consumer, dependency, containerId }) =>
            Effect.gen(function* () {
              expect(
                yield* Effect.result(provider.inspect({ app: plan.id, service: consumer })),
              ).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "ServiceNotFoundError" },
              });
              expect(
                yield* Effect.result(provider.inspect({ app: plan.id, service: dependency })),
              ).toMatchObject({
                _tag: "Success",
                success: { status: "running", containerId },
              });
              return new ServiceStartError({
                providerId: provider.id,
                service: consumer,
                operation: "test-continuation",
                message: "Dependency could not be prepared.",
                remediation: "Correct the dependency and retry.",
              });
            }),
        }),
      ),
    ),
  );
  expect(error).toMatchObject({
    _tag: "ServiceStartError",
    service: target.service,
    operation: "test-continuation",
  });
});

test("exec collects the exact stream bytes, including its trailing newline", async () => {
  const provider = makeTestRuntimeProvider();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* apply(provider);
        const command = { command: ["echo", "hello"] };
        const chunks = yield* Stream.runCollect(provider.execStream(target, command));
        const collected = yield* provider.exec(target, command);
        return { chunks: [...chunks], collected };
      }),
    ),
  );
  expect(result.collected).toEqual({ exitCode: 0, stdout: "echo hello\n", stderr: "" });
  expect(result.chunks).toEqual([
    { kind: "stdout", chunk: new TextEncoder().encode("echo hello\n") },
    { exitCode: 0 },
  ]);
});

test.each(["app", "service"] as const)(
  "missing %s fails service operations with ServiceNotFoundError",
  async (missing) => {
    const provider = makeTestRuntimeProvider();
    await Effect.runPromise(Effect.scoped(apply(provider)));
    const absent =
      missing === "app"
        ? { ...target, app: AppId.make("absent") }
        : { ...target, service: ServiceName.make("absent") };
    const operations = [
      provider.exec(absent, { command: ["echo"] }),
      Effect.scoped(Stream.runDrain(provider.execStream(absent, { command: ["echo"] }))),
      provider.inspect(absent),
      Stream.runDrain(provider.logs(absent, { follow: false })),
    ];
    for (const operation of operations) {
      const result = await Effect.runPromise(Effect.result(operation));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(ServiceNotFoundError);
    }
  },
);

test("apply observes only its services, preserves a running start time and isolates instances", async () => {
  const provider = makeTestRuntimeProvider();
  const web = plan.services[target.service];
  if (web === undefined) throw new Error("fixture requires web");
  const worker = ServiceName.make("worker");
  const canonicalRoot = AbsolutePath.make("/tmp/canonical-provider-app");
  const twoServices = {
    ...plan,
    identity: { appRoot: canonicalRoot, ownerKey: "test-owner" },
    services: { ...plan.services, [worker]: { ...web, name: worker } },
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* provider.apply(twoServices, { reconcile: true });
        const first = yield* provider.inspect(target);
        yield* TestClock.adjust("1 second");
        yield* provider.apply(twoServices, { reconcile: true });
        return {
          first,
          again: yield* provider.inspect(target),
          listed: yield* provider.list({}),
          empty: yield* makeTestRuntimeProvider().list({}),
        };
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.listed.map(({ service, status, appRoot }) => ({ service, status, appRoot }))).toEqual([
    { service: target.service, status: "running", appRoot: canonicalRoot },
    { service: worker, status: "running", appRoot: canonicalRoot },
  ]);
  expect(result.empty).toEqual([]);
  expect(result.again).toMatchObject({
    app: plan.id,
    appRoot: canonicalRoot,
    status: "running",
    service: target.service,
  });
  expect(result.again.containerId).toBe(result.first.containerId);
  expect(result.again.lastStartedAt).toEqual(result.first.lastStartedAt);
});

test("switching a service between parked and normal replaces its container; reapplying keeps it", async () => {
  const provider = makeTestRuntimeProvider();
  const web = plan.services[target.service];
  if (web === undefined) throw new Error("fixture requires web");
  const parked = {
    ...plan,
    services: { ...plan.services, [target.service]: { ...web, parked: true as const } },
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* provider.apply(parked, { reconcile: true });
        const first = yield* provider.inspect(target);
        yield* provider.apply(parked, { reconcile: true });
        const again = yield* provider.inspect(target);
        const [listed] = yield* provider.list({ app: plan.id, kind: "user" });
        yield* provider.bringDownObserved(again, "stop");
        const stopped = yield* provider.inspect(target);
        yield* provider.apply(plan, { reconcile: true });
        const normal = yield* provider.inspect(target);
        yield* provider.apply(plan, { reconcile: true });
        const normalAgain = yield* provider.inspect(target);
        yield* provider.apply(parked, { reconcile: true });
        return {
          first,
          again,
          listed,
          stopped,
          normal,
          normalAgain,
          reparked: yield* provider.inspect(target),
        };
      }),
    ),
  );
  expect(result.first).toMatchObject({ status: "running", parked: true });
  expect(result.listed).toMatchObject({ status: "running", parked: true });
  expect(result.again.containerId).toBe(result.first.containerId);
  expect(result.stopped.status).toBe("exited");
  expect(result.stopped).not.toHaveProperty("parked");
  expect(result.normal.status).toBe("running");
  expect(result.normal).not.toHaveProperty("parked");
  expect(result.normal.containerId).not.toBe(result.first.containerId);
  expect(result.normalAgain.containerId).toBe(result.normal.containerId);
  expect(result.reparked).toMatchObject({ status: "running", parked: true });
  expect(result.reparked.containerId).not.toBe(result.normal.containerId);
});

test("restart resumes a container that bring-down stopped", async () => {
  const provider = makeTestRuntimeProvider();
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* apply(provider);
        const first = yield* provider.inspect(target);
        yield* TestClock.adjust("1 second");
        yield* provider.bringDownObserved(first, "stop");
        const stopped = yield* provider.inspect(target);
        yield* provider.restart(target);
        return { first, stopped, resumed: yield* provider.inspect(target) };
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.stopped.status).toBe("exited");
  expect(result.stopped.lastStartedAt).toEqual(result.first.lastStartedAt);
  expect(result.resumed.status).toBe("running");
  expect(result.resumed.lastStartedAt?.getTime()).toBe((result.first.lastStartedAt?.getTime() ?? 0) + 1000);
});

test("host readiness without a delegate fails before creating containers", async () => {
  const provider = makeTestRuntimeProvider();
  const web = plan.services[target.service];
  if (web === undefined) throw new Error("fixture requires web");
  const readiness = Schema.decodeUnknownSync(HealthcheckPlan)({
    kind: "command",
    executionTarget: "host",
    command: ["true"],
    intervalSeconds: 0,
    timeoutSeconds: 1,
    retries: 1,
  });
  const result = await Effect.runPromise(
    Effect.result(
      Effect.scoped(
        provider.apply(
          { ...plan, services: { [target.service]: { ...web, readiness } } },
          { reconcile: true },
        ),
      ),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(HealthcheckTargetUnsupportedError);
  expect(await Effect.runPromise(provider.list({}))).toEqual([]);
});

test("removal requires the observed generation and destroy affects only its app", async () => {
  const provider = makeTestRuntimeProvider();
  await Effect.runPromise(Effect.scoped(apply(provider)));
  const observed = await Effect.runPromise(provider.inspect(target));
  const containerId = observed.containerId;
  if (containerId === undefined) throw new Error("fixture requires an observed container id");
  const absent = { service: target.service, action: "absent" } as const;
  expect(
    await Effect.runPromise(provider.bringDownObserved({ ...observed, containerId: "other" }, "remove")),
  ).toEqual(absent);
  expect(await Effect.runPromise(provider.bringDownObserved(observed, "remove"))).toEqual({
    service: target.service,
    containerId,
    action: "removed",
  });
  expect(await Effect.runPromise(provider.bringDownObserved(observed, "remove"))).toEqual(absent);
  await Effect.runPromise(Effect.scoped(apply(provider)));
  expect(await Effect.runPromise(provider.bringDownObserved(observed, "remove"))).toEqual(absent);
  const other = { ...plan, id: AppId.make("other") };
  await Effect.runPromise(Effect.scoped(provider.apply(other, { reconcile: true })));
  await Effect.runPromise(provider.bringDown(target, { containers: "remove", volumes: false }));
  expect((await Effect.runPromise(provider.list({}))).map((info) => info.app)).toEqual([other.id]);
});

test.each(["exit", "error"] as const)("apply fails on delegated readiness %s", async (failure) => {
  const provider = makeTestRuntimeProvider();
  const web = plan.services[target.service];
  if (web === undefined) throw new Error("fixture requires web");
  const readiness = Schema.decodeUnknownSync(HealthcheckPlan)({
    kind: "command",
    command: ["false"],
    intervalSeconds: 0,
    timeoutSeconds: 1,
    retries: 1,
  });
  const error = new ServiceStartError({
    providerId: "test",
    service: "web",
    operation: "readiness",
    message: "failed",
    remediation: "fix probe",
  });
  const result = await Effect.runPromise(
    Effect.result(
      Effect.scoped(
        provider.apply(
          { ...plan, services: { [target.service]: { ...web, readiness } } },
          {
            reconcile: true,
            executeReadinessAttempt: (service, probe) => {
              expect(service).toBe(target.service);
              expect(probe).toEqual(readiness);
              return failure === "error"
                ? Effect.fail(error)
                : Effect.succeed({ exitCode: 1, stdout: "", stderr: "" });
            },
          },
        ),
      ),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(ServiceStartError);
});
