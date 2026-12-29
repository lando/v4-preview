import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { bringUp, previewBringUp } from "@lando/container-runtime/podman/bring-up";
import {
  fixtureContainerLabels,
  fixtureHelperOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { type Seed, seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import {
  ProviderUnavailableError,
  SecretNotFoundError,
  type SecretStoreError,
  SecretStoreUnavailableError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  CertificateName,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  PortablePath,
  type SecretFilePlan,
  SecretReference,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ApplyOptions, LandoEvent, RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted, Result } from "effect";

import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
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
    /** The secret file that the service's container holds. */
    readonly held?: string;
    /** The containers that exist, `planned` by default. */
    readonly containers?: ReadonlyArray<Seed> | ((previewed: AppPlan) => ReadonlyArray<Seed>);
    readonly overrides?: Partial<RuntimeProviderShape>;
    readonly onStop?: () => void;
    readonly onEvent?: (event: LandoEvent) => void;
    /** Why the secret store cannot answer; by default it has nothing. */
    readonly storeFailure?: SecretStoreError;
    readonly apply?: RuntimeProviderShape["apply"];
  } = {},
) => {
  const actions: string[] = [];
  const delivered: string[] = [];
  const reads: string[] = [];
  let previews = 0;
  const seeds =
    options.containers ??
    Object.values(planned.services).map((service) => ({
      service,
      ...(service.artifact?.kind === "ref" ? { image: service.artifact.ref } : {}),
      ...(service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY] === undefined
        ? {}
        : { status: "exited" as const }),
      ...(options.held === undefined || service.name !== web.name ? {} : { held: options.held }),
    }));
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
    onBuild: () => {
      actions.push("build");
    },
    onPublish: (event) => Effect.sync(() => options.onEvent?.(event)),
    apply: options.apply ?? apply,
    onStop: ({ service }) => stopped(`stop ${service}`),
    onDestroy: (_target, { containers }) => stopped(`bring down: ${containers}`),
    secretStore: {
      id: "test",
      get: (reference) =>
        Effect.suspend(() => {
          reads.push(reference);
          return Effect.fail(
            options.storeFailure ??
              new SecretNotFoundError({
                secret: reference,
                message: `${reference} is not set.`,
                remediation: "Set it.",
              }),
          );
        }),
      has: () => Effect.succeed(false),
      list: Effect.succeed([]),
    },
    providerOverrides: {
      previewApply: (previewed, { reconcile, ...rest }) => {
        previews += 1;
        const { api } = seededEngine(previewed, typeof seeds === "function" ? seeds(previewed) : seeds);
        return previewBringUp(
          previewed,
          {
            ...fixtureHelperOptions,
            api,
            ctx: { providerId: "lando", remediation: "Retry.", env: {} },
            ...(reconcile === undefined ? {} : { reconcile }),
          },
          rest,
        );
      },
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
      ...options.overrides,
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
    ).pipe(Effect.provide(approvedProjectsLayer), Effect.provide(harness.layer)),
  );
  return { outcome, actions, delivered, reads, previews };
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

test.each([false, true])(
  "a restart with reconcile %p needs no build secret of an image it does not build",
  async (reconcile) => {
    const { outcome } = await run("restart", appWith([buildOnly]), { reconcile });
    expect(failureOf(outcome)).toBeUndefined();
  },
);

test.each(scopes)(
  "a restart of %s that replaces every container checks the build secret of an image it builds first",
  async (_label, services) => {
    const service = makeServicePlanFixture({
      ...buildOnly,
      artifact: { kind: "build", context: AbsolutePath.make(plan.root), specInline: "FROM scratch" },
    });
    const { outcome, actions } = await run("restart", appWith([service, other]), {
      services,
      reconcile: true,
      containers: (previewed) => [{ service, image: imageOf(previewed) }, { service: other }],
    });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
    expect(actions).toEqual([]);
  },
);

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

describe("a secret file that is too large", () => {
  test.each([
    [
      "is reported after a missing secret",
      withEnvironment,
      { _tag: "SecretNotFoundError", secret: "PASSWORD" },
    ],
    ["is reported once nothing is missing", withToken, { _tag: "EnvironmentValueResolutionError" }],
  ] as const)("%s", async (_label, service, error) => {
    writeFileSync(source, "x".repeat(70 * 1024));
    const { outcome, actions } = await run("rebuild", appWith([service]));
    expect(failureOf(outcome)).toMatchObject(error);
    expect(actions).toEqual([]);
  });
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
        ensureImage: () => Effect.succeed(undefined),
      }),
  });
  expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
  expect(changes).toEqual([]);
});

/** The image the preview expects `web` to run. */
const imageOf = ({ services }: AppPlan) => {
  const artifact = services[web.name]?.artifact;
  if (artifact?.kind !== "ref") throw new TypeError("Expected a projected image");
  return artifact.ref;
};

const changedSince = (service: ServicePlan) => [
  { service: makeServicePlanFixture({ ...service, command: ["earlier"] }), image: "node:22-alpine" },
];

describe("a restart with a changed setting", () => {
  test.each(scopes)("of %s stops nothing when an environment secret is missing", async (_label, services) => {
    const { outcome, actions } = await run("restart", appWith([environmentOnly]), {
      services,
      containers: changedSince(environmentOnly),
    });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "PASSWORD" });
    expect(actions).toEqual([]);
  });

  const pulled = makeServicePlanFixture({ ...environmentOnly, pullPolicy: "always" });
  const pulls = { capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true } };

  test.each(scopes)("of %s gets an image that is always pulled, then stops nothing", async (_, services) => {
    const { outcome, actions } = await run("restart", appWith([pulled]), {
      services,
      containers: changedSince(pulled),
      overrides: pulls,
    });
    expect(failureOf(outcome)).toMatchObject({ _tag: "SecretNotFoundError", secret: "PASSWORD" });
    expect(actions).toEqual(["build"]);
  });

  test.each(scopes)("of %s needs no secret when the pulled image is the same", async (_, services) => {
    const { outcome, actions, reads } = await run("restart", appWith([pulled]), {
      services,
      containers: [{ service: pulled, image: "node:22-alpine" }],
      overrides: pulls,
    });
    expect(failureOf(outcome)).toBeUndefined();
    expect(actions).toContain("apply");
    expect(reads).toEqual([]);
  });

  test.each(scopes)("of %s names every secret that is missing", async (_label, services) => {
    unlinkSync(source);
    const planned = makeServicePlanFixture({
      ...withEnvironment,
      environment: {
        ...withEnvironment.environment,
        TOKEN: { _tag: "SecretRef", reference: SecretReference.make("TOKEN") },
      },
    });
    const { outcome, actions } = await run("restart", appWith([planned]), {
      services,
      containers: changedSince(planned),
    });
    expect(failureOf(outcome)).toMatchObject({
      _tag: "SecretsUnavailableError",
      failures: [
        { id: "PASSWORD", services: ["web"] },
        { id: "TOKEN", services: ["web"] },
        { id: "token", services: ["web"] },
      ],
    });
    expect(actions).toEqual([]);
  });

  test("asks an unavailable store once and still names the missing file", async () => {
    unlinkSync(source);
    const planned = makeServicePlanFixture({
      ...withEnvironment,
      environment: {
        A: { _tag: "SecretRef", reference: SecretReference.make("A") },
        B: { _tag: "SecretRef", reference: SecretReference.make("B") },
      },
    });
    const { outcome } = await run("restart", appWith([planned]), {
      containers: changedSince(planned),
      storeFailure: new SecretStoreUnavailableError({
        storeId: "test",
        reason: "locked",
        message: "The store is locked.",
        remediation: "Unlock it.",
      }),
    });
    expect(failureOf(outcome)).toMatchObject({
      _tag: "SecretsUnavailableError",
      failures: [
        { _tag: "SecretStoreUnavailableError", storeId: "test", services: ["web"] },
        { _tag: "SecretNotFoundError", id: "token", services: ["web"] },
      ],
    });
  });
});

test.each(["restart", "rebuild"] as const)(
  "a %s whose certificates cannot be prepared leaves the app running",
  async (operation) => {
    const certified = makeServicePlanFixture({
      ...web,
      certs: { cn: CertificateName.make("web.test"), sans: [], caId: "fake" },
    });
    const { outcome, actions } = await run(operation, appWith([certified]));
    expect(failureOf(outcome)).toMatchObject({ _tag: "CaError" });
    expect(actions).toEqual([]);
  },
);

test.each(["start", "restart"] as const)(
  "a %s of an app without secrets asks for no decision",
  async (operation) => {
    const { outcome, previews } = await run(operation, appWith([web, other]));
    expect(failureOf(outcome)).toBeUndefined();
    expect(previews).toBe(0);
  },
);

describe("a start", () => {
  test("names every missing secret before it builds", async () => {
    unlinkSync(source);
    const planned = makeServicePlanFixture({
      ...withEnvironment,
      artifact: { kind: "build", context: AbsolutePath.make(plan.root), specInline: "FROM scratch" },
      buildSecrets: buildOnly.buildSecrets ?? [],
    });
    const { outcome, actions } = await run("start", appWith([planned]), { containers: [] });
    expect(failureOf(outcome)).toMatchObject({
      _tag: "SecretsUnavailableError",
      failures: [
        { id: "PASSWORD", services: ["web"] },
        { id: "token", services: ["web"] },
        { id: "token", services: ["web"] },
      ],
    });
    expect(actions).toEqual([]);
  });

  test.each(scopes)("of %s delivers a file its pre-start event wrote", async (_label, services) => {
    unlinkSync(source);
    const { outcome, delivered } = await run("start", appWith([withToken]), {
      services,
      containers: [],
      onEvent: ({ _tag }) => {
        if (_tag === "pre-start") writeFileSync(source, "written by pre-start");
      },
    });
    expect(failureOf(outcome)).toBeUndefined();
    expect(delivered).toEqual(["written by pre-start"]);
  });

  test("of a running service needs no environment secret", async () => {
    const { outcome, reads } = await run("start", appWith([environmentOnly]), {
      apply: () => Effect.succeed({ changed: false }),
    });
    expect(failureOf(outcome)).toBeUndefined();
    expect(reads).toEqual([]);
  });

  test("of a running service whose image result was lost needs no environment secret", async () => {
    const service = makeServicePlanFixture({
      ...environmentOnly,
      artifact: { kind: "build", context: AbsolutePath.make(plan.root), specInline: "FROM scratch" },
    });
    const { outcome, reads } = await run("start", appWith([service]), {
      containers: (previewed) => [{ service, image: imageOf(previewed) }],
      apply: () => Effect.succeed({ changed: false }),
    });
    expect(failureOf(outcome)).toBeUndefined();
    expect(reads).toEqual([]);
  });

  test.each([
    [
      "secret file",
      {
        secretFiles: [
          { ...secretFile, source: { kind: "file" as const, path: AbsolutePath.make(`${source}.missing`) } },
        ],
      },
    ],
    ["environment secret", { environment: withEnvironment.environment }],
  ])("asks for no %s of an idle job that has no container", async (_kind, need) => {
    const job = makeServicePlanFixture({
      ...prepareJob,
      secretFiles: [],
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "npm", consumers: [web.name] } },
      ...need,
    });
    const { outcome } = await run("start", appWith([withToken, job]), {
      containers: [{ service: withToken, image: "node:22-alpine", held: "current" }],
      apply: () => Effect.succeed({ changed: false }),
    });
    expect(failureOf(outcome)).toBeUndefined();
  });

  test("does not ask yet for a file that an earlier service's build writes", async () => {
    unlinkSync(source);
    const builder = makeServicePlanFixture({
      ...web,
      extensions: { "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "install" }] } },
    });
    const worker = makeServicePlanFixture({
      ...withToken,
      name: ServiceName.make("worker"),
      endpoints: [],
      provenance: { derivedFrom: web.name },
    });
    const { outcome, actions } = await run("start", appWith([builder, worker]), { containers: [] });
    expect(actions.slice(0, 2)).toEqual(["build", "apply"]);
    expect(failureOf(outcome)).toMatchObject({ secret: "token" });
  });
});

describe("a start that keeps a running service", () => {
  const start = async (service: ServicePlan, overrides: Partial<RuntimeProviderShape> = {}) => {
    const warnings: unknown[] = [];
    const result = await run("start", appWith([service]), {
      held: "earlier",
      overrides,
      onEvent: (event) => {
        if (event._tag === "message.warn" && event.code === "LANDO_SECRET_FILE_STALE") warnings.push(event);
      },
      apply: () => Effect.succeed({ changed: false, services: { [web.name]: { action: "kept" } } }),
    });
    expect(failureOf(result.outcome)).toBeUndefined();
    return { ...result, warnings };
  };

  test("warns once when its secret file differs from what it started with", async () => {
    const { warnings, reads } = await start(withToken);
    expect(warnings).toMatchObject([
      {
        remediation: "Run `lando restart -s web` to give it the current file.",
        context: { service: "web", files: "token" },
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("earlier");
    expect(reads).toEqual([]);
  });

  test("says nothing when the file is unchanged", async () => {
    writeFileSync(source, "earlier");
    expect((await start(withToken)).warnings).toEqual([]);
  });

  test("says nothing when the file is gone", async () => {
    unlinkSync(source);
    expect((await start(withToken)).warnings).toEqual([]);
  });

  test("says nothing when the container cannot be read", async () => {
    const { warnings } = await start(withToken, {
      readContainerSecrets: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "readContainerSecrets",
            message: "The container cannot be read.",
            remediation: "Retry.",
          }),
        ),
    });
    expect(warnings).toEqual([]);
  });

  test("reads no container for a secret from a store", async () => {
    let read = 0;
    const stored = makeServicePlanFixture({
      ...web,
      secretFiles: [
        {
          ...secretFile,
          source: {
            kind: "value",
            value: { _tag: "SecretRef", reference: SecretReference.make("PASSWORD") },
          },
        },
      ],
    });
    const { warnings } = await start(stored, {
      readContainerSecrets: () =>
        Effect.sync(() => {
          read += 1;
          return [];
        }),
    });
    expect({ warnings, read }).toEqual({ warnings: [], read: 0 });
  });
});
