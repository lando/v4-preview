import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { DateTime } from "effect";
import { appStepBatches, appSteps } from "../../src/services/build-app-plan.ts";

const planWithSteps = (buildSteps: ReadonlyArray<unknown>): AppPlan => {
  const provider = ProviderId.make("test");
  const name = ServiceName.make("web");
  return {
    id: AppId.make("app-build-plan"),
    name: "App build plan",
    slug: "app-build-plan",
    root: AbsolutePath.make("/tmp/app-build-plan"),
    provider,
    services: {
      [name]: {
        name,
        type: "node",
        provider,
        artifact: { kind: "ref", ref: "node:22", digest: "sha256:first" },
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: {
          resolvedAt: DateTime.makeUnsafe("2026-07-17T00:00:00Z"),
          source: "build-app-plan.test",
          runtime: 4,
        },
        extensions: { "@lando/core/service-features": { buildSteps } },
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata: {
      resolvedAt: DateTime.makeUnsafe("2026-07-17T00:00:00Z"),
      source: "build-app-plan.test",
      runtime: 4,
    },
    extensions: {},
  };
};

describe("appSteps", () => {
  test("batches ready steps in input order and waits for every internal predecessor", () => {
    // Given
    const steps = appSteps(
      planWithSteps([
        { id: "z", phase: "app", command: { command: ["z"] } },
        { id: "a", phase: "app", command: { command: ["a"] } },
        { id: "join", phase: "app", command: { command: ["join"] } },
      ]),
    ).map((entry, index) => ({
      ...entry,
      step: { ...entry.step, dependsOn: index === 2 ? ["web:app:z", "web:app:a"] : ["external:running"] },
    }));
    // When
    const result = appStepBatches(steps);
    // Then
    expect(result._tag).toBe("Batches");
    if (result._tag === "Batches") {
      expect(result.batches.map((batch) => batch.map(({ step }) => step.id))).toEqual([
        ["web:app:z", "web:app:a"],
        ["web:app:join"],
      ]);
    }
  });

  test("reports residual cycle and blocked-tail edges after removing ready steps", () => {
    // Given
    const steps = appSteps(
      planWithSteps([
        { id: "ready", phase: "app", command: { command: ["ready"] } },
        { id: "a", phase: "app", command: { command: ["a"] } },
        { id: "b", phase: "app", command: { command: ["b"] } },
        { id: "tail", phase: "app", command: { command: ["tail"] } },
      ]),
    ).map((entry, index) => ({
      ...entry,
      step: {
        ...entry.step,
        dependsOn: [[], ["web:app:b", "web:app:ready"], ["web:app:a"], ["web:app:b"]][index] ?? [],
      },
    }));
    // When
    const result = appStepBatches(steps);
    // Then
    expect(result).toEqual({
      _tag: "Cycle",
      edges: ["web:app:a -> web:app:b", "web:app:b -> web:app:a", "web:app:tail -> web:app:b"],
    });
  });

  test("orders authored steps for the same service after explicit dependencies", () => {
    // Given
    const plan = planWithSteps([
      { id: "prepare", phase: "app", command: { command: ["prepare"] }, dependsOn: ["db:running"] },
      { id: "install", phase: "app", command: { command: ["install"] } },
    ]);

    // When
    const steps = appSteps(plan).map(({ step }) => step);

    // Then
    expect(steps.map((step) => [step.id, step.dependsOn])).toEqual([
      ["web:app:prepare", ["db:running"]],
      ["web:app:install", ["web:app:prepare"]],
    ]);
  });

  test("gives repeated commands at distinct authored positions distinct cache identities", () => {
    // Given
    const plan = planWithSteps([
      { id: "first", phase: "app", command: { command: ["npm", "install"] } },
      { id: "second", phase: "app", command: { command: ["npm", "install"] } },
    ]);

    // When
    const steps = appSteps(plan).map(({ step }) => step);

    // Then
    expect(steps[0]?.buildKey).not.toBe(steps[1]?.buildKey);
  });

  test("resolves authored dependency ids to service-scoped step ids", () => {
    // Given
    const plan = planWithSteps([
      { id: "setup", phase: "app", command: { command: ["setup"] } },
      { id: "prepare", phase: "app", command: { command: ["prepare"] } },
      {
        id: "install",
        phase: "app",
        command: { command: ["install"] },
        dependsOn: ["setup", "db:running"],
      },
    ]);

    // When
    const install = appSteps(plan)[2]?.step;

    // Then
    expect(install?.dependsOn).toEqual(["web:app:setup", "db:running", "web:app:prepare"]);
  });

  test("invalidates app cache identity when the built artifact changes", () => {
    // Given
    const first = planWithSteps([{ id: "install", phase: "app", command: { command: ["install"] } }]);
    const service = first.services[ServiceName.make("web")];
    if (service === undefined) throw new TypeError("web service fixture is missing");
    const rebuilt: AppPlan = {
      ...first,
      services: {
        ...first.services,
        [service.name]: { ...service, artifact: { kind: "ref", ref: "node:22", digest: "sha256:second" } },
      },
    };

    // When
    const firstKey = appSteps(first)[0]?.step.buildKey;
    const rebuiltKey = appSteps(rebuilt)[0]?.step.buildKey;

    // Then
    expect(rebuiltKey).not.toBe(firstKey);
  });

  test("returns typed cycle data instead of throwing", () => {
    // Given
    const plan = planWithSteps([
      {
        id: "prepare",
        phase: "app",
        command: { command: ["prepare"] },
        dependsOn: ["install"],
      },
      { id: "install", phase: "app", command: { command: ["install"] } },
    ]);

    // When
    const result = appStepBatches(appSteps(plan));

    // Then
    expect(result).toEqual({
      _tag: "Cycle",
      edges: ["web:app:prepare -> web:app:install", "web:app:install -> web:app:prepare"],
    });
  });

  test("keeps valid app steps when an artifact step uses a different command shape", () => {
    // Given
    const plan = planWithSteps([
      { id: "image", phase: "build", command: ["prepare-image"] },
      { id: "install", phase: "app", command: { command: ["npm", "install"] } },
    ]);

    // When
    const steps = appSteps(plan);

    // Then
    expect(steps.map(({ step }) => step.id)).toEqual(["web:app:install"]);
  });

  test("ignores malformed app steps without dropping valid app siblings", () => {
    // Given
    const plan = planWithSteps([
      { id: "broken", phase: "app", command: { argv: ["not-a-provider-command"] } },
      { id: "install", phase: "app", command: { command: ["npm", "install"] } },
    ]);

    // When
    const steps = appSteps(plan);

    // Then
    expect(steps.map(({ step }) => step.id)).toEqual(["web:app:install"]);
  });

  test("runs a feature's string app step through sh -c, as a build step's string command runs", () => {
    const plan = planWithSteps([{ id: "trust", phase: "app", command: "update-ca-certificates && echo ok" }]);

    const [appStep] = appSteps(plan);

    expect(appStep?.command).toEqual({ command: ["sh", "-c", "update-ca-certificates && echo ok"] });
  });

  test("runs a feature's argv app step as that command", () => {
    // Given: the argv form a service feature declares through the SDK
    const plan = planWithSteps([{ id: "trust", phase: "app", command: ["sh", "-c", "true"], user: "root" }]);

    // When
    const [appStep] = appSteps(plan);

    // Then
    expect(appStep?.command).toEqual({ command: ["sh", "-c", "true"] });
    expect(appStep?.step.command).toEqual(["sh", "-c", "true"]);
  });

  test("copies resolved container user onto the app BuildStep", () => {
    // Given
    const plan = planWithSteps([
      { id: "install", phase: "app", command: { command: ["npm", "install"] }, user: "node" },
    ]);

    // When
    const step = appSteps(plan)[0]?.step;

    // Then
    expect(step?.user).toBe("node");
  });

  test("omits BuildStep.user when the intent has no resolved user", () => {
    // Given
    const plan = planWithSteps([{ id: "install", phase: "app", command: { command: ["npm", "install"] } }]);

    // When
    const step = appSteps(plan)[0]?.step;

    // Then
    expect(step).toBeDefined();
    if (step === undefined) throw new TypeError("app step is missing");
    expect("user" in step).toBe(false);
  });

  test("gives otherwise-identical steps different cache identities when users differ", () => {
    // Given
    const asNode = planWithSteps([
      { id: "install", phase: "app", command: { command: ["npm", "install"] }, user: "node" },
    ]);
    const asWww = planWithSteps([
      { id: "install", phase: "app", command: { command: ["npm", "install"] }, user: "www-data" },
    ]);

    // When
    const nodeKey = appSteps(asNode)[0]?.step.buildKey;
    const wwwKey = appSteps(asWww)[0]?.step.buildKey;

    // Then
    expect(nodeKey).not.toBe(wwwKey);
  });
});
