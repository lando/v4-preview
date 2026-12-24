import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import { HOST_PROXY_CREDENTIAL_ENV_NAMES } from "@lando/sdk/secrets";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted, Stream } from "effect";
import { withOutputRegistration } from "../../src/providers/output-policy.ts";
import { appOutputEnvironmentNames, registerProviderOutput } from "../../src/providers/output-redaction.ts";

const planWith = (environment: Readonly<Record<string, string>>, eligible = false) =>
  makeAppPlanFixture({
    id: AppId.make("names"),
    name: "names",
    slug: "names",
    root: AbsolutePath.make("/tmp/names"),
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        type: "test",
        environment,
        extensions: eligible ? { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } } : {},
      }),
    },
  });

test("requests exact-secret names from desired and applied plans, including removed references", () => {
  const desired = planWith({
    NEW: "${secret:new}",
    STILL: "${secret:current}",
    REMOVED: "now literal",
    TEXT: "prefix ${secret:embedded}",
    PASSWORD: "literal",
  });
  const applied = planWith({
    OLD: "${secret:old}",
    STILL: "${secret:previous}",
    REMOVED: "${secret:removed}",
  });
  expect(appOutputEnvironmentNames([desired, applied])).toEqual({ web: ["NEW", "STILL", "OLD", "REMOVED"] });
});

test("keeps a removed-but-applied service's exact-secret names", () => {
  const applied = planWith({ OLD: "${secret:old}" });
  const desired = { ...applied, services: {} };
  expect(appOutputEnvironmentNames([desired, applied])).toEqual({ web: ["OLD"] });
});

test("requests host-proxy credentials only for eligible services in either plan", () => {
  const applied = planWith({}, true);
  const base = planWith({});
  const web = base.services[ServiceName.make("web")];
  if (web === undefined) throw new Error("Missing test service");
  const desired: AppPlan = makeAppPlanFixture({
    ...base,
    services: {
      [web.name]: web,
      [ServiceName.make("ordinary")]: makeServicePlanFixture({ ...web, name: ServiceName.make("ordinary") }),
    },
    primaryService: base.primaryService,
  });
  expect(appOutputEnvironmentNames([desired, applied])).toEqual({
    web: [...HOST_PROXY_CREDENTIAL_ENV_NAMES],
    ordinary: [],
  });
});

test("invalid and embedded references never expand the generic environment read", () => {
  expect(
    appOutputEnvironmentNames([
      planWith({ INVALID: "${secret:..}", EMBEDDED: "${secret:one}/suffix", PUBLIC: "visible" }),
    ]),
  ).toEqual({ web: [] });
});

test("registration filters applied plans by app and masks values for removed references", async () => {
  const desired = {
    ...planWith({ CURRENT: "${secret:current}", REMOVED: "literal" }),
    root: AbsolutePath.make("/"),
  };
  const applied = planWith({ REMOVED: "${secret:old}" });
  const foreign = { ...planWith({ FOREIGN: "${secret:foreign}" }), id: AppId.make("foreign") };
  const requested: Readonly<Record<string, ReadonlyArray<string>>>[] = [];
  const redaction = makeRedactionService();
  const output = await Effect.runPromise(
    Effect.gen(function* () {
      yield* registerProviderOutput({
        target: { app: desired.id, plan: desired },
        appliedPlans: [applied, foreign],
        provider: {
          ...TestRuntimeProvider,
          readAppEnvironment: (_target, names) =>
            Effect.sync(() => {
              expect(_target.plan).toBeUndefined();
              requested.push(names);
              return [{ value: Redacted.make("removed-applied-private") }];
            }),
        },
      });
      return (yield* redaction.forProfile("secrets")).redactString("removed-applied-private");
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(requested).toEqual([{ web: ["CURRENT", "REMOVED"] }]);
  expect(output).toBe("[redacted]");
});

test("masks the secret part of a composed variable and what a container's secret files hold", async () => {
  const target = PortablePath.make("/run/secrets/token");
  const base = planWith({});
  const web = base.services[ServiceName.make("web")];
  if (web === undefined) throw new Error("Missing test service");
  const plan: AppPlan = makeAppPlanFixture({
    ...base,
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        environment: {
          DSN: {
            _tag: "BoundText",
            parts: ["postgres://app:", { reference: "PASSWORD", encoding: "raw" }, "@db/app"],
          },
        },
        secretFiles: [
          {
            name: "token",
            target,
            uid: 0,
            gid: 0,
            mode: 0o444,
            source: { kind: "environment", variable: "UNSET_HERE" },
          },
        ],
      }),
    },
    primaryService: base.primaryService,
  });
  const requested: unknown[] = [];
  const redaction = makeRedactionService();
  const output = await Effect.runPromise(
    Effect.gen(function* () {
      yield* registerProviderOutput({
        target: { app: plan.id, plan },
        appliedPlans: [],
        provider: {
          ...TestRuntimeProvider,
          readAppEnvironment: () =>
            Effect.succeed([
              {
                value: Redacted.make("postgres://app:composed-canary@db/app"),
                variable: { service: web.name, name: "DSN" },
              },
            ]),
          readSecretFiles: (_target, targets) =>
            Effect.sync(() => {
              requested.push(targets);
              const content = Redacted.make(new TextEncoder().encode("container-canary\n"));
              return [{ service: web.name, target, content }];
            }),
        },
      });
      return (yield* redaction.forProfile("secrets")).redactString("composed-canary then container-canary");
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(requested).toEqual([{ web: [target] }]);
  expect(output).toBe("[redacted] then [redacted]");
});

test("a container read by id adds its own secret files, which no plan describes", async () => {
  const redaction = makeRedactionService();
  const plan = planWith({});
  const reads: unknown[] = [];
  const output = await Effect.runPromise(
    Effect.gen(function* () {
      yield* registerProviderOutput({
        target: { app: plan.id, containerId: "leftover" },
        appliedPlans: [plan],
        provider: {
          ...TestRuntimeProvider,
          readAppEnvironment: () => Effect.succeed([]),
          readSecretFiles: (target, targets) =>
            Effect.sync(() => {
              reads.push([target, targets]);
              return [
                {
                  service: "removed",
                  target: PortablePath.make("/run/secrets/old"),
                  content: Redacted.make(new TextEncoder().encode("leftover-file-canary\n")),
                },
              ];
            }),
        },
      });
      return (yield* redaction.forProfile("secrets")).redactString("got leftover-file-canary");
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(reads).toEqual([[{ app: plan.id, containerId: "leftover" }, {}]]);
  expect(output).toBe("got [redacted]");
});

test("an environment value whose encoded reference a program decodes is masked in both forms", async () => {
  const redaction = makeRedactionService();
  const base = planWith({});
  const web = base.services[ServiceName.make("web")];
  if (web === undefined) throw new Error("Missing test service");
  const plan: AppPlan = makeAppPlanFixture({
    ...base,
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        environment: {
          DSN: {
            _tag: "BoundText",
            parts: ["pg://", { reference: "PASSWORD", encoding: "uri-component" }, "@db"],
          },
        },
      }),
    },
  });
  const output = await Effect.runPromise(
    Effect.gen(function* () {
      yield* registerProviderOutput({
        target: { app: plan.id, plan },
        appliedPlans: [],
        provider: {
          ...TestRuntimeProvider,
          readAppEnvironment: () =>
            Effect.succeed([
              { value: Redacted.make("pg://q%40z%2Fk@db"), variable: { service: "web", name: "DSN" } },
            ]),
        },
      });
      return (yield* redaction.forProfile("secrets")).redactString("q@z/k and q%40z%2Fk");
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(output).toBe("[redacted] and [redacted]");
});

test("a container the engine can't open stops output, but not the build that replaces it", async () => {
  const path = PortablePath.make("/run/secrets/token");
  const secretFiles = [
    {
      name: "token",
      target: path,
      uid: 0,
      gid: 0,
      mode: 0o444,
      source: { kind: "environment", variable: "T" },
    },
  ] as const;
  const [broken, healthy] = [ServiceName.make("broken"), ServiceName.make("healthy")];
  const plan = makeAppPlanFixture({
    ...planWith({}),
    services: {
      [broken]: makeServicePlanFixture({ name: broken, type: "test", secretFiles }),
      [healthy]: makeServicePlanFixture({ name: healthy, type: "test", secretFiles }),
    },
    primaryService: undefined,
  });
  const unopened = new ProviderUnavailableError({
    providerId: "test",
    operation: "readSecretFiles",
    message: "The container can't be opened.",
    remediation: "Restore the mount.",
  });
  const redaction = makeRedactionService();
  const built: string[] = [];
  const runtime: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    readAppEnvironment: () => Effect.succeed([]),
    readSecretFiles: (_target, targets) =>
      Object.hasOwn(targets, broken)
        ? Effect.fail(unopened)
        : Effect.succeed([
            { service: healthy, target: path, content: Redacted.make(Buffer.from("healthy-canary")) },
          ]),
    buildArtifact: (request) =>
      Effect.sync(() => {
        built.push(String(request.service));
        return { providerId: ProviderId.make("test"), ref: "built" };
      }),
    logs: () => Stream.die(new Error("Output that can't be masked must not be read.")),
  };
  const provider = withOutputRegistration(runtime, (target, origin) =>
    registerProviderOutput({ target, origin, provider: runtime, appliedPlans: [plan] }).pipe(
      Effect.provideService(RedactionService, redaction),
    ),
  );
  const target = { app: plan.id, plan };

  const logs = await Effect.runPromise(
    provider.logs({ ...target, service: healthy }, { follow: false }).pipe(Stream.runDrain, Effect.flip),
  );
  await Effect.runPromise(
    Effect.scoped(
      provider.buildArtifact({
        ...target,
        service: broken,
        buildKey: "key",
        ref: "built",
        labels: {},
      }),
    ),
  );
  const text = (await Effect.runPromise(redaction.forProfile("secrets"))).redactString("got healthy-canary");

  expect(logs).toEqual(unopened);
  expect(built).toEqual([broken]);
  expect(text).toBe("got [redacted]");
});
