import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { bringUp } from "@lando/container-runtime/podman/bring-up";
import {
  fixtureContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { SecretNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  PortablePath,
  type SecretFilePlan,
  SecretReference,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ApplyOptions, RuntimeProviderShape } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted, Result } from "effect";

import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const source = join(plan.root, "relaunch-token.txt");
const target = PortablePath.make("/run/secrets/token");
const secretFile: SecretFilePlan = {
  name: "token",
  target,
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "file", path: AbsolutePath.make(source) },
};
const other = makeServicePlanFixture({ ...web, name: ServiceName.make("other"), endpoints: [] });
const appWith = (services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    primaryService: plan.primaryService,
  });
const withToken = makeServicePlanFixture({ ...web, secretFiles: [secretFile] });
const withEnvironment = makeServicePlanFixture({
  ...withToken,
  environment: { PASSWORD: { _tag: "SecretRef", reference: SecretReference.make("PASSWORD") } },
});
const prepareJob = makeServicePlanFixture({
  ...withToken,
  name: ServiceName.make("web-prepare"),
  endpoints: [],
  extensions: { [BUILD_PREPARE_JOB_EXTENSION_KEY]: { consumer: web.name, digest: "steps" } },
});

type Operation = "restart" | "rebuild" | "start";
const operations = { restart: restartApp, rebuild: rebuildApp, start: startApp };

const run = async (
  operation: Operation,
  planned: AppPlan,
  options: {
    readonly services?: ReadonlyArray<ServiceName> | undefined;
    readonly reconcile?: boolean;
    readonly held?: string;
    readonly onStop?: () => void;
    readonly apply?: RuntimeProviderShape["apply"];
  } = {},
) => {
  const actions: string[] = [];
  const delivered: string[] = [];
  const reads: string[] = [];
  const stopped = (label: string) => {
    actions.push(label);
    options.onStop?.();
  };
  const apply = (applied: AppPlan, applyOptions: ApplyOptions) =>
    Effect.gen(function* () {
      actions.push("apply");
      for (const service of Object.values(applied.services))
        for (const file of (yield* applyOptions.resolveSecretFiles?.(service) ?? Effect.succeed([])) ?? [])
          delivered.push(new TextDecoder().decode(Redacted.value(file.content)));
      return { changed: true };
    });
  const harness = makeHarness({
    plannedApp: planned,
    apply: options.apply ?? apply,
    onStop: ({ service }) => stopped(`stop ${service}`),
    onDestroy: (_target, { containers }) => stopped(`bring down: ${containers}`),
    secretStore: {
      id: "test",
      get: (reference) =>
        Effect.suspend(() => {
          reads.push(reference);
          return Effect.fail(
            new SecretNotFoundError({
              secret: "PASSWORD",
              message: "PASSWORD is not set.",
              remediation: "Set it.",
            }),
          );
        }),
      has: () => Effect.succeed(false),
      list: Effect.succeed([]),
    },
    providerOverrides: {
      readContainerSecrets: () =>
        Effect.succeed(
          options.held === undefined
            ? []
            : [
                {
                  containerId: "held",
                  service: web.name,
                  environment: {},
                  secretVariables: [],
                  imageDefaults: [],
                  files: [{ target, content: Redacted.make(new TextEncoder().encode(options.held)) }],
                },
              ],
        ),
    },
  });
  const outcome = await Effect.runPromise(
    Effect.result(
      operations[operation](
        {
          ...(options.services === undefined ? {} : { services: options.services }),
          ...(options.reconcile === undefined ? {} : { reconcile: options.reconcile }),
        },
        { plan: planned, root: planned.root, app: { kind: "user", id: planned.id, root: planned.root } },
      ),
    ).pipe(Effect.provide(harness.layer)),
  );
  return { outcome, actions, delivered, reads };
};

const failureOf = (outcome: Result.Result<unknown, unknown>) =>
  Result.isFailure(outcome) ? outcome.failure : undefined;

beforeEach(() => writeFileSync(source, "current"));
afterAll(() => rmSync(source, { force: true }));

const scopes = [
  ["the whole app", undefined],
  ["one service", [web.name]],
] as const;

describe.each(["restart", "rebuild"] as const)("%s", (operation) => {
  test.each(scopes)("of %s stops nothing when a secret file is missing", async (_label, services) => {
    unlinkSync(source);
    const { outcome, actions } = await run(operation, appWith([withToken, other]), { services });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
    expect(actions).toEqual([]);
  });

  test.each(scopes)(
    "of %s delivers a secret file that was written after the stop",
    async (_label, services) => {
      const { outcome, delivered, actions } = await run(operation, appWith([withToken, other]), {
        services,
        held: "current",
        onStop: () => writeFileSync(source, "written by an event step"),
      });
      expect(failureOf(outcome)).toBeUndefined();
      expect(actions[0]).not.toBe("apply");
      expect(delivered).toEqual(["written by an event step"]);
    },
  );

  test("of a service does not need another service's secret file", async () => {
    unlinkSync(source);
    const { outcome } = await run(operation, appWith([withToken, other]), { services: [other.name] });
    expect(failureOf(outcome)).toBeUndefined();
  });
});

test.each(scopes)(
  "a restart of %s with a rotated file checks the new environment first",
  async (_, services) => {
    const { outcome, actions } = await run("restart", appWith([withEnvironment]), {
      services,
      held: "earlier",
    });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "PASSWORD" });
    expect(actions).toEqual([]);
  },
);

const environmentOnly = makeServicePlanFixture({ ...web, environment: withEnvironment.environment });
const buildOnly = makeServicePlanFixture({
  ...web,
  buildSecrets: [
    {
      name: "token",
      id: "npm",
      uid: 0,
      gid: 0,
      mode: 0o444,
      source: { kind: "file", path: AbsolutePath.make(`${source}.missing`) },
    },
  ],
});

test.each(scopes)("a restart of %s without secret files reads no secret", async (_label, services) => {
  const { outcome, reads, actions } = await run("restart", appWith([environmentOnly, other]), { services });
  expect(failureOf(outcome)).toBeUndefined();
  expect(actions).toContain("apply");
  expect(reads).toEqual([]);
});

describe.each([
  ["an environment value", environmentOnly, "PASSWORD"],
  ["an image build", buildOnly, "token"],
] as const)("a rebuild whose secret for %s is missing", (_kind, service, secret) => {
  test.each(scopes)("of %s stops nothing", async (_label, services) => {
    const { outcome, actions } = await run("rebuild", appWith([service, other]), { services });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret });
    expect(actions).toEqual([]);
  });
});

test("a restart needs no image build secret", async () => {
  const { outcome } = await run("restart", appWith([buildOnly]));
  expect(failureOf(outcome)).toBeUndefined();
});

test("a restart that keeps the container needs no environment secret", async () => {
  const { outcome, reads } = await run("restart", appWith([withEnvironment]), { held: "current" });
  expect(failureOf(outcome)).toBeUndefined();
  expect(reads).toEqual([]);
});

test.each([
  ["rebuild", {}],
  ["restart", { reconcile: true }],
] as const)("a %s that replaces every container checks its environment first", async (operation, options) => {
  const { outcome, actions } = await run(operation, appWith([withEnvironment]), {
    ...options,
    held: "current",
  });
  expect(failureOf(outcome)).toMatchObject({ secret: "PASSWORD" });
  expect(actions).toEqual([]);
});

describe("a prepare job's own secret file", () => {
  const job = makeServicePlanFixture({
    ...prepareJob,
    secretFiles: [
      { ...secretFile, name: "job", source: { kind: "file", path: AbsolutePath.make(`${source}.missing`) } },
    ],
  });
  // The apply is where a real provider leaves an idle job alone.
  const apply: RuntimeProviderShape["apply"] = () => Effect.succeed({ changed: true });

  test("does not stop a restart that keeps the service's container", async () => {
    const { outcome } = await run("restart", appWith([withToken, job]), { held: "current", apply });
    expect(failureOf(outcome)).toBeUndefined();
  });

  test.each([
    ["restart with a rotated file", "restart", "earlier"],
    ["rebuild", "rebuild", "current"],
  ] as const)("is checked before a %s stops the service", async (_label, operation, held) => {
    const { outcome, actions } = await run(operation, appWith([withToken, job]), { held, apply });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "job" });
    expect(actions).toEqual([]);
  });
});

test("a start whose secret file is missing keeps the container under an earlier name", async () => {
  unlinkSync(source);
  const planned = appWith([withToken]);
  const changes: string[] = [];
  const api: EngineHttpApi = {
    request: ({ method, path }) =>
      Effect.sync(() => {
        if (method !== "GET") changes.push(`${method} ${path}`);
        return path.startsWith("/containers/json")
          ? {
              status: 200,
              body: JSON.stringify([
                {
                  Id: "earlier",
                  Names: ["/earlier-name"],
                  State: "running",
                  Labels: fixtureContainerLabels(planned, withToken),
                },
              ]),
            }
          : { status: 404, body: "{}" };
      }),
  };
  const { outcome } = await run("start", planned, {
    apply: (applied, applyOptions) =>
      bringUp(applied, {
        ...fixtureHelperOptions,
        ...applyOptions,
        api,
        ctx: { providerId: "lando", remediation: "Retry.", env: {} },
        ensureImage: () => Effect.void,
      }),
  });
  expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
  expect(changes).toEqual([]);
});
