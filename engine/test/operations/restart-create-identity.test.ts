import { expect, test } from "bun:test";
import type { EngineHttpApi, EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { networkOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { bringUp } from "@lando/container-runtime/podman/bring-up";
import { inspect } from "@lando/container-runtime/podman/inspect";
import {
  fixtureContainerLabels as commonContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import type { AppPlan, AppPlanBase, AppliedAppPlan, ServicePlan } from "@lando/sdk/schema";
import {
  ServiceName,
  appliedPlanRecord,
  landoAppNetworkName,
  landoSharedNetworkName,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { restartApp } from "../../src/operations/restart.ts";
import { serviceWithArtifact } from "../../src/services/build-artifact-runner.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const declared: ServicePlan = makeServicePlanFixture({
  ...web,
  artifact: { kind: "ref", ref: "postgres:17" },
  environment: { PASSWORD: { _tag: "SecretRef", reference: "AUTHORING_DB" } },
  extensions: {
    "@lando/core/service-features": {
      buildSteps: [{ id: "scaffold", phase: "build", command: ["mkdir", "-p", "/etc/lando"] }],
    },
  },
});
const sibling = { ...web, name: ServiceName.make("worker") };
const desired: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: declared, [sibling.name]: sibling },
  primaryService: plan.primaryService,
});
const realized = serviceWithArtifact(declared, {
  providerId: plan.provider,
  ref: "lando-build-lando-web-fixture",
  digest: "sha256:built-fixture",
  origin: "build",
});
const recordedDesired = appliedPlanRecord(desired);
const applied: AppliedAppPlan = {
  ...recordedDesired,
  services: { ...desired.services, [web.name]: realized },
};

const runRestart = (
  options: {
    readonly driftAtStop?: boolean;
    readonly initiallyStopped?: boolean;
    readonly missingContainer?: boolean;
    readonly allowsCreationValues?: boolean;
  } = {},
) => {
  const mutations: string[] = [];
  const secretReads: string[] = [];
  const requests: EngineHttpRequest[] = [];
  const inspections: (AppPlanBase | undefined)[] = [];
  let running = options.initiallyStopped !== true;
  let exists = options.missingContainer !== true;
  let containerId = "retained-container";
  const anonymousVolumeName = "a".repeat(64);
  let labels = options.missingContainer === true ? {} : commonContainerLabels(desired, realized);
  const privateNetworkName = landoAppNetworkName(applied);
  const sharedNetworkName = landoSharedNetworkName(applied);
  if (privateNetworkName === undefined || sharedNetworkName === undefined)
    throw new TypeError("Restart fixture requires private and shared network names.");
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (
          request.method === "GET" &&
          request.path === `/networks/${encodeURIComponent(privateNetworkName)}`
        )
          return {
            status: 200,
            body: JSON.stringify({
              Id: "retained-private-network",
              Name: privateNetworkName,
              Driver: "bridge",
              Labels: networkOwnershipLabels(applied),
            }),
          };
        if (request.method === "GET" && request.path === `/networks/${encodeURIComponent(sharedNetworkName)}`)
          return { status: 200, body: "{}" };
        if (request.path.startsWith("/networks/") || request.path.startsWith("/libpod/networks/"))
          throw new Error(`Unexpected network request: ${request.method} ${request.path}`);
        if (request.method === "GET" && request.path.startsWith("/containers/json"))
          return { status: 200, body: "[]" };
        if (request.method === "GET" && request.path === `/volumes/${anonymousVolumeName}`)
          return { status: 200, body: JSON.stringify({ Name: anonymousVolumeName, Labels: null }) };
        if (request.method === "GET" && request.path.endsWith("/json")) {
          return exists
            ? {
                status: 200,
                body: JSON.stringify({
                  Id: containerId,
                  Config: { Labels: labels },
                  State: { Running: running },
                  Mounts: [
                    {
                      Type: "volume",
                      Name: anonymousVolumeName,
                      Destination: "/var/lib/postgresql/data",
                    },
                  ],
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          containerId = "recreated-container";
          exists = true;
          return { status: 201, body: "{}" };
        }
        if (request.path.endsWith("/start")) running = true;
        return { status: 204, body: "" };
      }),
  };
  const harness = makeHarness({
    plannedApp: desired,
    exec: () => Effect.die("Selected restart must not seed a GPG home"),
    inspect: (target) => {
      inspections.push(target.plan);
      return inspect(target.plan ?? desired, target, {
        api,
        ctx: { providerId: "lando", remediation: "Retry.", env: {} },
        ...fixtureHelperOptions,
      });
    },
    onStop: () => {
      mutations.push("stop");
      running = false;
      if (options.driftAtStop === true)
        labels = commonContainerLabels(desired, { ...realized, command: ["changed"] });
    },
    apply: (runtimePlan, runtimeOptions) => {
      mutations.push("apply");
      expect(Object.keys(runtimePlan.services)).toEqual([web.name]);
      // The build stamped the derived artifact before apply, and restart never re-resolved the base ref.
      expect(runtimePlan.services[web.name]?.artifact).toEqual(realized.artifact);
      return bringUp(runtimePlan, {
        ...fixtureHelperOptions,
        ...runtimeOptions,
        api,
        ctx: { providerId: "lando", remediation: "Retry.", env: {} },
        ensureImage:
          options.allowsCreationValues === true
            ? () => Effect.succeed(undefined)
            : () => Effect.die("restart must not pull"),
        resolveServiceEnvironment:
          options.allowsCreationValues === true
            ? () => Effect.succeed({ PASSWORD: "resolved-secret" })
            : () => Effect.die("restart must not resolve creation values"),
      });
    },
    // The artifact build stamps the applied artifact onto the selected service.
    buildResult: (buildPlan) =>
      buildPlan.id !== desired.id
        ? buildPlan
        : { ...buildPlan, services: { ...buildPlan.services, [web.name]: realized } },
    providerOverrides: {
      buildArtifact: () => Effect.die("restart must not build an artifact"),
      pullArtifact: () => Effect.die("restart must not pull"),
    },
    secretStore: {
      id: "recording",
      get: (reference) =>
        Effect.sync(() => {
          secretReads.push(reference);
          return "resolved-secret";
        }),
      has: () => Effect.succeed(true),
      list: Effect.succeed([]),
    },
  });
  const operation = restartApp(
    { services: [web.name] },
    { plan: desired, root: desired.root, app: { kind: "user", id: desired.id, root: desired.root } },
  ).pipe(
    Effect.provideService(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        base: harness.runtimeProviderRegistry,
        resolveAppliedPlan: () => Effect.succeed(applied),
      }),
    ),
    Effect.provide(approvedProjectsLayer),
    Effect.provide(harness.layer),
  );
  return { operation, mutations, secretReads, requests, inspections, harness };
};

test("selected restart retains a built container with unchanged descriptor intent", async () => {
  // Given a container created from a derived artifact, not the authored base ref.
  const restart = runRestart();
  // When restarting only that service.
  await Effect.runPromise(restart.operation);
  // Then it restarts in place without consulting creation values or replacing the container.
  expect(restart.mutations).toEqual(["stop", "apply"]);
  expect(restart.requests.filter((request) => request.method !== "GET")).toMatchObject([
    { method: "POST", path: expect.stringContaining("/start") },
  ]);
  expect(restart.secretReads).toEqual([]);
  expect(byTag(restart.harness.events, "message.info")).toEqual([]);
});

test("selected restart recreates a container whose create intent drifted after preflight", async () => {
  // Given matching preflight evidence that changes when the container is stopped.
  const restart = runRestart({ driftAtStop: true, allowsCreationValues: true });
  // When the apply re-inspects the stopped container.
  await Effect.runPromise(restart.operation);
  // Then it replaces the container and announces the replacement instead of refusing.
  expect(restart.mutations).toEqual(["stop", "apply"]);
  expect(
    restart.requests.some(
      (request) => request.method === "POST" && request.path.startsWith("/containers/create"),
    ),
  ).toBe(true);
  const notices = byTag(restart.harness.events, "message.info").map((event) => event.body);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("because its configuration changed");
  expect(notices[0]).toContain("/var/lib/postgresql/data");
});

test("selected restart starts a stopped container without resolving creation values", async () => {
  // Given an existing stopped container whose anonymous volume must survive.
  const restart = runRestart({ initiallyStopped: true });
  // When the apply runs.
  await Effect.runPromise(restart.operation);
  // Then its only engine mutation starts the existing container, retaining every mount.
  expect(restart.requests.filter((request) => request.method !== "GET")).toMatchObject([
    { method: "POST", path: expect.stringContaining("/start") },
  ]);
  expect(restart.mutations).toEqual(["stop", "apply"]);
  expect(restart.secretReads).toEqual([]);
  expect(byTag(restart.harness.events, "message.info")).toEqual([]);
});

test("selected restart creates a missing container and announces it", async () => {
  // Given the service lost its container between start and this restart.
  const restart = runRestart({ missingContainer: true, allowsCreationValues: true });
  // When the restart runs.
  await Effect.runPromise(restart.operation);
  // Then it creates the container and announces the creation.
  expect(
    restart.requests.some(
      (request) => request.method === "POST" && request.path.startsWith("/containers/create"),
    ),
  ).toBe(true);
  expect(byTag(restart.harness.events, "message.info").map((event) => event.body)).toEqual([
    "web had no container, so Lando created one.",
  ]);
});
