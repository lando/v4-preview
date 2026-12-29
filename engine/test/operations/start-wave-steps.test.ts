import { expect, test } from "bun:test";
import { type AppPlan, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Layer, Redacted, Stream } from "effect";
import { startApp } from "../../src/operations/start.ts";
import * as Builds from "../../src/services/build-orchestrator.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const service = (name: string, dependsOn: string[] = []) => ({
  ...web,
  name: ServiceName.make(name),
  endpoints: [],
  extensions: {
    "@lando/core/service-features": { buildSteps: [{ phase: "app", id: "run", command: name, dependsOn }] },
  },
});
const worker = { ...service("worker"), provenance: { derivedFrom: "web" } };
const target = (plan: AppPlan) => ({
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
});

test("a cross-service prerequisite brings its dependent step into the worker wave", async () => {
  const desired = {
    ...plan,
    services: { web: service("web"), worker, client: service("client", ["worker:app:run"]) },
  };
  const steps: string[] = [];
  const h = makeHarness({
    plannedApp: desired,
    providerOverrides: {
      execStream: ({ service }) => {
        steps.push(service);
        return Stream.make({ exitCode: 0 });
      },
    },
  });
  await Effect.runPromise(
    startApp({}, target(desired)).pipe(Effect.provide(Layer.provideMerge(Builds.layer, h.layer))),
  );
  expect(steps).toEqual(["web", "worker", "client"]);
});

const needs = (name: string) => [
  { service: ServiceName.make(name), condition: "service_started" as const, required: true },
];

test.each(["steps", "barriers"])(
  "contradictory %s fail before mutation with the responsible edges",
  async (kind) => {
    const desired = {
      ...plan,
      services:
        kind === "steps"
          ? {
              web: service("web", ["worker:app:run"]),
              worker: { ...worker, ...service("worker", ["web:app:run"]) },
            }
          : {
              web: service("web", ["consumer:app:run"]),
              worker,
              consumer: { ...service("consumer"), dependsOn: needs("worker") },
              unrelated: service("unrelated"),
            },
    };
    const changes: string[] = [];
    const h = makeHarness({
      plannedApp: desired,
      onBuild: () => changes.push("build"),
      onApply: () => changes.push("apply"),
    });
    const error = await Effect.runPromise(
      Effect.flip(startApp({}, target(desired)).pipe(Effect.provide(h.layer))),
    );
    expect(error).toMatchObject({
      _tag: "ProviderInternalError",
      operation: kind === "steps" ? "buildAppPlan" : "activationWaves",
    });
    if (error._tag !== "ProviderInternalError") throw error;
    if (kind === "steps") expect(JSON.stringify(error.details)).toContain("worker:app:run");
    else {
      for (const edge of ["worker waits for web's build.app", "consumer depends on worker", "web:app:run"])
        expect(error.message).toContain(edge);
      expect(error.message).not.toContain("unrelated");
    }
    expect(changes).toEqual([]);
  },
);

test("a secret shared by the source and worker is resolved once per activation", async () => {
  const environment = { TOKEN: { _tag: "SecretRef" as const, reference: "API_TOKEN" } };
  const desired = {
    ...plan,
    services: { web: { ...service("web"), environment }, worker: { ...worker, environment } },
  };
  let reads = 0;
  const h = makeHarness({
    plannedApp: desired,
    secretStore: {
      id: "test",
      get: () => Effect.sync(() => `value-${++reads}`),
      has: () => Effect.succeed(true),
      list: Effect.succeed(["API_TOKEN"]),
    },
  });
  await Effect.runPromise(
    startApp({}, target(desired)).pipe(Effect.provide(approvedProjectsLayer), Effect.provide(h.layer)),
  );
  expect(reads).toBe(1);
});

test("a worker started in a later wave gets its own secret files", async () => {
  const source = { kind: "value" as const, value: { _tag: "SecretRef" as const, reference: "API_TOKEN" } };
  const secretFiles = [
    { name: "token", target: PortablePath.make("/run/secrets/token"), uid: 0, gid: 0, mode: 0o444, source },
  ];
  const desired = {
    ...plan,
    services: { web: { ...service("web"), secretFiles }, worker: { ...worker, secretFiles } },
  };
  const delivered: unknown[] = [];
  const h = makeHarness({
    plannedApp: desired,
    secretStore: {
      id: "test",
      get: () => Effect.succeed("stored-token"),
      has: () => Effect.succeed(true),
      list: Effect.succeed(["API_TOKEN"]),
    },
    onApply: (wave, options) =>
      Effect.forEach(Object.values(wave.services), (service) =>
        Effect.gen(function* () {
          for (const { target, content } of (yield* options?.resolveSecretFiles?.(service) ?? Effect.void) ??
            [])
            delivered.push([service.name, target, new TextDecoder().decode(Redacted.value(content))]);
        }),
      ).pipe(Effect.asVoid),
  });
  await Effect.runPromise(
    startApp({}, target(desired)).pipe(Effect.provide(approvedProjectsLayer), Effect.provide(h.layer)),
  );
  expect(delivered).toEqual([
    ["web", "/run/secrets/token", "stored-token"],
    ["worker", "/run/secrets/token", "stored-token"],
  ]);
});
