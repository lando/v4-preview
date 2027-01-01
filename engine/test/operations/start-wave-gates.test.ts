import { expect, onTestFinished, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { networkOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { serviceContainerName } from "@lando/container-runtime/plan";
import { bringUp } from "@lando/container-runtime/podman/bring-up";
import {
  type ScheduledStart,
  runServiceStartSchedule,
} from "@lando/container-runtime/service-start-schedule";
import {
  fixtureContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import {
  AbsolutePath,
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Cause, DateTime, Effect, Layer, Schema, Stream } from "effect";
import type { AdmissionError } from "../../src/execution/admission.ts";
import { readCredentialConvergenceFailures } from "../../src/lifecycle/credential-convergence-failures.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { startApp } from "../../src/operations/start.ts";
import * as Builds from "../../src/services/build-orchestrator.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { activation } from "../lifecycle/activation-credentials-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const service = (name: string): ServicePlan => ({ ...web, endpoints: [], name: ServiceName.make(name) });
const source = {
  ...service("web"),
  extensions: { "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "install" }] } },
};
const worker = { ...service("worker"), provenance: { derivedFrom: "web" } };
const target = (plan: AppPlan) => ({
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
});
const completed = (service: ServicePlan) => ({
  service: service.name,
  condition: "service_completed_successfully" as const,
  required: true,
});
const needs = (service: ServicePlan) => ({
  service: service.name,
  condition: "service_started" as const,
  required: true,
});

// The config fixture starts cold. Otherwise only web and its database are running.
const wire = (desired: AppPlan, jobExit = 0, config?: string) => {
  const calls: string[] = [];
  const boxes = new Map(
    Object.values(desired.services).map((s) => [
      serviceContainerName(desired, s.name),
      {
        service: s.name,
        labels: fixtureContainerLabels(desired, s),
        running: config === undefined && (s.name === "web" || s.name === "db"),
        // A kept consumer can have an old, failed environment job from a previous attempt.
        exit: s.name === "env" ? 7 : 0,
        exists: config === undefined,
      },
    ]),
  );
  const api: EngineHttpApi = {
    request: ({ method, path, body }) =>
      Effect.sync(() => {
        if (path.startsWith("/networks/"))
          return {
            status: 200,
            body: JSON.stringify({
              Name: decodeURIComponent(path.slice(10)),
              Id: path,
              Driver: "bridge",
              Labels: networkOwnershipLabels(desired),
            }),
          };
        if (path.startsWith("/containers/json")) return { status: 200, body: "[]" };
        const create = path.startsWith("/containers/create?name=");
        const name = decodeURIComponent(
          create ? (path.split("=")[1] ?? "") : (path.match(/\/containers\/([^/?]+)/u)?.[1] ?? ""),
        );
        const box = boxes.get(name);
        if (box === undefined) throw new TypeError(`${method} ${path}`);
        if (create) {
          calls.push(`create:${box.service}`);
          box.exists = true;
          box.labels = Schema.decodeUnknownSync(
            Schema.Struct({ Labels: Schema.Record(Schema.String, Schema.String) }),
          )(body).Labels;
          return { status: 201, body: JSON.stringify({ Id: name }) };
        }
        if (!box.exists) return { status: 404, body: "{}" };
        if (method === "GET" && path.endsWith("/json"))
          return {
            status: 200,
            body: JSON.stringify({
              Id: name,
              Config: { Labels: box.labels },
              Mounts: [],
              State: { Running: box.running, Status: box.running ? "running" : "exited", ExitCode: box.exit },
            }),
          };
        if (path.includes("/wait")) {
          calls.push(`wait:${box.service}`);
          return { status: 200, body: String(box.exit) };
        }
        if (method === "DELETE") box.exists = false;
        if (path.endsWith("/stop")) box.running = false;
        if (path.endsWith("/start")) {
          calls.push(box.service);
          if (box.service === "cache") return { status: 500, body: '{"message":"cache failed"}' };
          box.running = box.service !== "job" && box.service !== "env";
          if (box.service === "env") box.exit = 0;
          if (box.service === "job" && calls.includes("build:web")) box.exit = jobExit;
        }
        return { status: 204, body: "" };
      }),
    stream: () => Stream.empty,
  };
  const h = makeHarness({
    plannedApp: desired,
    inspect: ({ service }) =>
      Effect.succeed({
        app: desired.id,
        providerId: desired.provider,
        service,
        containerId: service,
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
        ...(service === "env" || service === "job"
          ? {
              status: "exited" as const,
              exitCode: boxes.get(serviceContainerName(desired, service))?.exit ?? 1,
            }
          : { status: "running" as const }),
        publications: { status: "unknown" as const },
      }),
    providerOverrides: {
      waitForExit: ({ service }) =>
        Effect.succeed({
          exitCode: boxes.get(serviceContainerName(desired, service))?.exit ?? 1,
        }),
      execStream: ({ service }) => {
        calls.push(`build:${service}`);
        if (service === web.name) {
          if (config) writeFileSync(config, "changed");
          const job = boxes.get(serviceContainerName(desired, "job"));
          if (job) job.exit = jobExit;
        }
        return Stream.make({ exitCode: 0 });
      },
    },
    onStop: ({ service }) => {
      const box = boxes.get(serviceContainerName(desired, service));
      if (box) box.running = false;
    },
    apply: (wave, options) =>
      bringUp(wave, {
        ...fixtureHelperOptions,
        ...options,
        userDataRoot: config === undefined ? undefined : join(config, "..", "data"),
        api,
        ctx: { providerId: "lando", env: {}, remediation: "Retry." },
      }),
  });
  return { calls, layer: Layer.provideMerge(Builds.layer, h.layer) };
};

test.each([true, false])(
  "a failed cache start respects later consumers (worker requires it: %p)",
  async (required) => {
    const cache = service("cache");
    const desired = {
      ...plan,
      services: {
        cache,
        web: { ...source, dependsOn: required ? [{ ...needs(cache), required: false }] : [] },
        worker: { ...worker, dependsOn: [{ ...needs(cache), required }] },
      },
    };
    const { calls, layer } = wire(desired);
    const result = await Effect.runPromise(
      Effect.result(startApp({}, target(desired)).pipe(Effect.provide(layer))),
    );
    expect(calls).toContain("cache");
    expect(result._tag).toBe(required ? "Failure" : "Success");
    expect(calls.includes("worker")).toBe(!required);
  },
);

test.each([0, 7])(
  "a kept web leaves the shared environment and authored job to guard worker startup (exit %d)",
  async (exit) => {
    const env = {
      ...service("env"),
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "node", consumers: ["web", "worker"] } },
    };
    const job = service("job");
    const desired = {
      ...plan,
      services: {
        env,
        job,
        web: { ...source, dependsOn: exit === 0 ? [completed(env)] : [completed(env), completed(job)] },
        worker: { ...worker, dependsOn: [completed(env), completed(job)] },
      },
    };
    const { calls, layer } = wire(desired, exit);
    const result = await Effect.runPromise(
      Effect.result(startApp({}, target(desired)).pipe(Effect.provide(layer))),
    );
    expect(calls.filter((c) => c === "job")).toHaveLength(1);
    expect(calls).toContain("build:web");
    if (exit === 0) {
      expect(result._tag).toBe("Success");
      expect(calls.indexOf("job")).toBeGreaterThan(calls.indexOf("build:web"));
      expect(calls.indexOf("env")).toBeGreaterThan(calls.indexOf("build:web"));
      expect(calls.indexOf("worker")).toBeGreaterThan(Math.max(calls.indexOf("env"), calls.indexOf("job")));
    } else {
      expect(result._tag).toBe("Failure");
      expect(calls.lastIndexOf("wait:job")).toBeGreaterThan(calls.indexOf("build:web"));
      expect(calls).not.toContain("worker");
    }
  },
);

test("cold shared job runs once and rewriting web's config doesn't recreate it for tail", async () => {
  const root = mkdtempSync(join(tmpdir(), "wave-config-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config");
  writeFileSync(config, "initial");
  const job = service("job");
  const desired: AppPlan = {
    ...plan,
    services: {
      [job.name]: job,
      [web.name]: {
        ...source,
        dependsOn: [completed(job)],
        mounts: [
          {
            type: "bind",
            source: AbsolutePath.make(config),
            target: PortablePath.make("/config"),
            readOnly: true,
            realization: "passthrough",
            fileMode: 0o440,
          },
        ],
      },
      [worker.name]: { ...worker, dependsOn: [completed(job)] },
      [ServiceName.make("tail")]: { ...service("tail"), dependsOn: [needs(source), needs(worker)] },
    },
  };
  const { calls, layer } = wire(desired, 0, config);
  await Effect.runPromise(startApp({}, target(desired)).pipe(Effect.provide(layer)));
  expect(calls.filter((c) => ["job", "web", "worker", "tail"].includes(c))).toEqual([
    "job",
    "web",
    "worker",
    "tail",
  ]);
  expect(calls.filter((c) => c === "wait:job")).toHaveLength(2);
});

test("rebuild replaces the database once, keeps that change and builds each service once", async () => {
  const db = { ...service("db"), extensions: source.extensions };
  const desired = { ...plan, services: { db, web: source, worker: { ...worker, dependsOn: [needs(db)] } } };
  const { calls, layer } = wire(desired);
  const result = await Effect.runPromise(
    rebuildApp({ services: [web.name, worker.name] }, target(desired)).pipe(Effect.provide(layer)),
  );
  expect(calls.filter((c) => c === "create:db" || c === "build:db")).toEqual(["create:db", "build:db"]);
  expect(result.servicesStarted.find((s) => s.name === "db")?.container?.action).toBe("replaced");
});

test.each(["changed", "verified", "recovered", "retried", "build-failed"] as const)(
  "a green earlier database gates the worker on credential verification (%s)",
  async (scenario) => {
    let later = false;
    const first = ["recovered", "retried", "build-failed"].includes(scenario);
    const fixture = activation(first ? "mssql" : "postgres", {
      generation: () => (scenario === "changed" ? "replaced" : "fixture-generation"),
    });
    if (!fixture.provider.observeBoundVolume) throw new TypeError("missing credential volume proof");
    const db = {
      ...fixture.db,
      name: ServiceName.make("db"),
      readiness: {
        kind: "command" as const,
        command: ["true"],
        intervalSeconds: 0,
        retries: 1,
        timeoutSeconds: 3,
      },
    };
    const desired = {
      ...fixture.target,
      services: {
        db,
        web:
          scenario === "retried"
            ? {
                ...source,
                dependsOn: [{ ...needs(db), condition: "service_healthy" as const, required: false }],
              }
            : source,
        worker: { ...worker, dependsOn: [{ ...needs(db), condition: "service_healthy" as const }] },
      },
    };
    const calls: string[] = [];
    let recorded = 0;
    const store = makeTestStateStore();
    const h = makeHarness({
      plannedApp: desired,
      stateStore: {
        ...store,
        service: {
          ...store.service,
          open: (spec) =>
            Effect.map(store.service.open(spec), (bucket) => ({
              ...bucket,
              mutate: (change) => {
                if (spec.namespace === "credential-convergence-failures") recorded++;
                return bucket.mutate(change);
              },
            })),
        },
      },
      onBuildApp: (wave) => {
        if (scenario === "build-failed" && wave.services[web.name]) throw new TypeError("build failed");
      },
      locateVolume: fixture.provider.locateVolume,
      inspect: ({ service }) =>
        Effect.succeed({
          app: desired.id,
          appRoot: desired.root,
          providerId: desired.provider,
          service,
          containerId: `native-${service}`,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
          status: "running" as const,
          publications: { status: "unknown" as const },
        }),
      providerOverrides: {
        healthyDependencyContinuation: true,
        observeBoundVolume: fixture.provider.observeBoundVolume,
        execStream: (...args) =>
          first && !later
            ? Stream.make({ kind: "stdout", chunk: new TextEncoder().encode("0\n0\n") }, { exitCode: 0 })
            : fixture.provider.execStream(...args),
      },
      apply: (wave, options) =>
        Effect.gen(function* () {
          later = Object.hasOwn(wave.services, worker.name);
          const result = yield* runServiceStartSchedule<AdmissionError, never>(wave, {
            ...(options.completionPlan === undefined ? {} : { activationPlan: options.completionPlan }),
            observeUnscheduledDependency: () => Effect.succeed({ _tag: "Running" as const, service: db }),
            execHealthcheck: () =>
              Effect.sync(() => {
                calls.push("green");
                return { exitCode: 0 };
              }),
            waitForExit: () => Effect.die("no jobs"),
            startService: (service, admit) =>
              Effect.gen(function* (): Effect.fn.Return<
                ScheduledStart,
                import("@lando/sdk/services").ProviderError | AdmissionError
              > {
                const admission = yield* admit;
                if (admission._tag === "Blocked") return { changed: false, gateBlocked: true };
                for (const edge of admission.greenDependencies) {
                  const error = yield* options.continueHealthyDependency?.({
                    consumer: service.name,
                    dependency: edge.service,
                    containerId: "native-db",
                    createdVolumes: [],
                  }) ?? Effect.void;
                  if (error === undefined) continue;
                  calls.push(`refused:${service.name}`);
                  if (edge.required) return yield* error;
                }
                calls.push(service.name);
                return { changed: true };
              }),
          });
          return {
            changed: result._tag === "Settled" && result.changed,
            ...(!later && scenario !== "changed" ? { services: { db: { action: "started" as const } } } : {}),
          };
        }),
    });
    const result = await Effect.runPromiseExit(startApp({}, target(desired)).pipe(Effect.provide(h.layer)));
    const failures = await Effect.runPromise(
      readCredentialConvergenceFailures(store.service, routeOwnerFromPlan(desired).ownerKey),
    );
    if (scenario === "build-failed") {
      expect(result._tag).toBe("Failure");
      expect(calls).not.toContain("worker");
      expect({ recorded, failures }).toEqual({
        recorded: 1,
        failures: { kind: "known", services: new Set([db.name]) },
      });
      return;
    }
    expect(calls).toContain("green");
    expect(fixture.calls.volume).toBeGreaterThan(0);
    if (scenario !== "changed") {
      expect(result._tag).toBe("Success");
      expect(fixture.calls.exec).toBe(1);
      expect({ recorded, failures }).toEqual({
        recorded: 1,
        failures: { kind: "known", services: new Set() },
      });
      expect(calls).toContain("worker");
      expect(calls.filter((call) => call.startsWith("refused"))).toEqual(
        scenario === "retried" ? ["refused:web"] : [],
      );
      if (result._tag === "Success")
        expect(result.value.servicesStarted.find((s) => s.name === "db")?.state).toBe("ready");
      return;
    }
    if (result._tag === "Success") throw new TypeError(`worker escaped credential gate: ${calls}`);
    expect(Cause.squash(result.cause)).toMatchObject({
      _tag: "ServiceStartError",
      operation: "database-credential-convergence",
      service: worker.name,
      details: { dependency: db.name, reason: "target-changed" },
    });
    expect(fixture.calls.exec).toBe(0);
    expect(calls).not.toContain("worker");
  },
);
