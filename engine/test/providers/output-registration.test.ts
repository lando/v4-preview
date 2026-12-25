import { expect, test } from "bun:test";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { PluginLoadError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppliedAppPlan,
  GlobalConfig,
  PluginManifest,
  PortablePath,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  type ProviderError,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Schema, type Scope, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { providerMemberPolicy } from "../../src/providers/output-policy.ts";
import { makeRuntimeProviderRegistry } from "../../src/providers/registry.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { containerHolding } from "../../src/testing/output-provider.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("output-boundary"),
  name: "output-boundary",
  slug: "output-boundary",
  root: AbsolutePath.make("/tmp/output-boundary"),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({ type: "node" }),
  },
});
const target = { app: plan.id, service: ServiceName.make("web") };
const command = { command: ["printenv"] };
const spec = { owner: target, image: "test", command: ["printenv"] };
const canary = "registry-environment-private";
const registryLayer = (
  provider: RuntimeProviderShape,
  redaction = makeRedactionService(),
  appliedPlans: ReadonlyArray<AppliedAppPlan> = [appliedPlanRecord(plan)],
) => {
  const id = ProviderId.make(provider.id);
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@test/output",
    version: "1.0.0",
    api: 4,
    contributes: { providers: [id] },
  });
  const modules: ReadonlyArray<LandoPluginModule> = [
    {
      name: manifest.name,
      manifest,
      runtimeProviders: new Map([
        [
          id,
          {
            id,
            appliedStateInventory: () =>
              Effect.succeed({
                plans: appliedPlans,
                unreadable: [
                  {
                    appId: AppId.make("unrelated"),
                    reason: "unreadable" as const,
                    path: "/state/unrelated.json",
                  },
                ],
              }),
            readAppliedPlanStrict: (_ctx: unknown, appId: string) =>
              Effect.succeed(appliedPlans.find((plan) => plan.id === appId)),
            make: () => Effect.succeed(provider),
          },
        ],
      ]),
    },
  ];
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId: id });
  const unsupported = (name: string) =>
    Effect.fail(
      new PluginLoadError({
        message: "unused",
        pluginName: name,
        remediation: "Install or register the plugin, then retry.",
      }),
    );
  return makeRuntimeProviderRegistry(modules, {
    enforce: async () => undefined,
    verify: async () => undefined,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ConfigService, {
          load: Effect.succeed(config),
          get: (key) => Effect.succeed(config[key]),
        }),
        Layer.succeed(PluginRegistry, {
          list: Effect.succeed([manifest]),
          load: unsupported,
          loadServiceType: unsupported,
          loadServiceFeature: unsupported,
          loadAppFeature: unsupported,
        }),
        Layer.succeed(Downloader, Effect.runSync(makeTestDownloader()).service),
        Layer.succeed(ContainerHelperAssets, {
          locate: () => Effect.die("unused helper"),
          resolve: () => Effect.die("unused helper"),
        }),
        Layer.succeed(ManagedFileService, Effect.runSync(makeTestManagedFileStore()).service),
        Layer.succeed(
          PathsService,
          makeLandoPaths({ userDataRoot: `/tmp/output-boundary-${crypto.randomUUID()}` }),
        ),
        Layer.succeed(StateStore, makeTestStateStore().service),
        Layer.succeed(AppPlanSanitizer, { sanitizeForPersistence: (value) => appliedPlanRecord(value) }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null))),
          ),
        ),
        Layer.succeed(RedactionService, redaction),
      ),
    ),
  );
};

type OutputMethod = "exec" | "execStream" | "logs" | "run" | "runStream" | "copyFromService";
type Invoke = (provider: RuntimeProviderShape) => Effect.Effect<unknown, ProviderError, Scope.Scope>;
const calls: Readonly<Record<OutputMethod, Invoke>> = {
  exec: (provider: RuntimeProviderShape) => provider.exec(target, command),
  execStream: (provider: RuntimeProviderShape) => Stream.runCollect(provider.execStream(target, command)),
  logs: (provider: RuntimeProviderShape) => Stream.runCollect(provider.logs(target, { follow: false })),
  run: (provider: RuntimeProviderShape) => provider.run(spec),
  runStream: (provider: RuntimeProviderShape) => Stream.runCollect(provider.runStream(spec)),
  copyFromService: (provider: RuntimeProviderShape) =>
    Stream.runCollect(provider.copyFromService(target, { sourcePath: PortablePath.make("/file") })),
};

const outputProvider = (emit: () => string): RuntimeProviderShape => ({
  ...TestRuntimeProvider,
  exec: () => Effect.sync(() => ({ exitCode: 0, stdout: emit(), stderr: "" })),
  execStream: () => Stream.make({ kind: "stdout", chunk: new TextEncoder().encode(emit()) }),
  logs: () => Stream.make({ service: target.service, stream: "stdout", line: emit() }),
  run: () => Effect.sync(() => ({ exitCode: 0, stdout: emit(), stderr: "" })),
  runStream: () => Stream.make({ kind: "stderr", chunk: new TextEncoder().encode(emit()) }),
  copyFromService: () => Stream.make(new TextEncoder().encode(emit())),
});

test.each(Object.entries(calls))("%s registers before its first output", async (_member, invoke) => {
  const redaction = makeRedactionService();
  const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
  const observations: string[] = [];
  let reads = 0;
  const emit = () => {
    observations.push(redactor.redactString(canary));
    return canary;
  };
  const provider: RuntimeProviderShape = {
    ...outputProvider(emit),
    readContainerSecrets: () =>
      Effect.sync(() => {
        reads++;
        return containerHolding([canary]);
      }),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(RuntimeProviderRegistry, (registry) =>
        registry.select(plan).pipe(Effect.flatMap(invoke)),
      ),
    ).pipe(Effect.provide(registryLayer(provider, redaction))),
  );
  expect(observations).toEqual(["[redacted]"]);
  expect(reads).toBe(1);
});

test.each(Object.entries(calls))(
  "%s shows a container's output only after reading it, and a helper's own without",
  async (member, invoke) => {
    let outputs = 0;
    const emit = () => {
      outputs++;
      return canary;
    };
    const provider: RuntimeProviderShape = {
      ...outputProvider(emit),
      readContainerSecrets: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "test",
            operation: "readContainerSecrets",
            message: "Read denied",
            remediation:
              "Install or start the `test` provider and confirm it can perform `readContainerSecrets`.",
          }),
        ),
    };
    const result = await Effect.runPromise(
      Effect.result(
        Effect.scoped(
          Effect.flatMap(RuntimeProviderRegistry, (registry) =>
            registry.select(plan).pipe(Effect.flatMap(invoke)),
          ),
        ),
      ).pipe(Effect.provide(registryLayer(provider))),
    );
    // Helpers print what they are given, which is registered where it is resolved.
    const helper = member === "run" || member === "runStream";
    expect(result).toMatchObject(
      helper
        ? { _tag: "Success" }
        : {
            _tag: "Failure",
            failure: { _tag: "ProviderUnavailableError", operation: "readContainerSecrets" },
          },
    );
    expect(outputs).toBe(helper ? 1 : 0);
  },
);

test("output registration retains readable plan secrets beside unrelated protected state", async () => {
  const redaction = makeRedactionService();
  const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
  const base = Object.values(plan.services)[0];
  if (base === undefined) throw new TypeError("the test plan has no service");
  const recorded = { ...plan, services: { [base.name]: { ...base, environment: { DB_PASSWORD: canary } } } };
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry.select(plan.provider);
      return (yield* provider.exec(target, command)).stdout;
    }).pipe(
      Effect.provide(
        registryLayer(
          {
            ...outputProvider(() => redactor.redactString(canary)),
            readContainerSecrets: () => Effect.succeed([]),
          },
          redaction,
          [appliedPlanRecord(recorded)],
        ),
      ),
    ),
  );
  expect(observed).toBe("[redacted]");
});

test("buildArtifact registers the spec's app and plan before building", async () => {
  // Given a plan only the dispatched build spec carries.
  const canary = "build-registration-canary";
  const baseService = Object.values(plan.services)[0];
  if (baseService === undefined) throw new TypeError("the test plan has no service");
  const specPlan: AppPlan = makeAppPlanFixture({
    ...plan,
    id: AppId.make("output-boundary-spec"),
    slug: "output-boundary-spec",
    services: {
      [baseService.name]: makeServicePlanFixture({
        ...baseService,
        environment: { DB_PASSWORD: canary, STORED: { _tag: "SecretRef", reference: "STORED" } },
      }),
    },
    primaryService: plan.primaryService,
  });
  const redaction = makeRedactionService();
  const redactor = await Effect.runPromise(redaction.forProfile("secrets"));
  const order: string[] = [];
  const apps: string[] = [];
  const observations: string[] = [];
  const buildProvider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    readContainerSecrets: (selector) =>
      Effect.sync(() => {
        order.push("register");
        apps.push(String(selector.app));
        return [];
      }),
    buildArtifact: () =>
      Effect.sync(() => {
        order.push("buildArtifact");
        observations.push(redactor.redactString(canary));
        return { providerId: ProviderId.make("test"), ref: "built" };
      }),
  };

  // When
  await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(RuntimeProviderRegistry, (registry) =>
        registry.select(plan).pipe(
          Effect.flatMap((selected) =>
            selected.buildArtifact({
              labels: { "dev.lando.test": "output-registration" },
              app: specPlan.id,
              service: baseService.name,
              plan: specPlan,
              buildKey: "registration",
              ref: "built",
            }),
          ),
        ),
      ),
    ).pipe(Effect.provide(registryLayer(buildProvider, redaction, []))),
  );

  // Then
  expect(order).toEqual(["register", "buildArtifact"]);
  expect(apps).toEqual([String(specPlan.id)]);
  expect(observations).toEqual(["[redacted]"]);
});

test("metadata and lifecycle members never read app environment", async () => {
  let reads = 0;
  const provider = {
    ...TestRuntimeProvider,
    readContainerSecrets: () =>
      Effect.sync(() => {
        reads++;
        return [];
      }),
  };
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const selected = yield* (yield* RuntimeProviderRegistry).select(plan);
        for (const [member, [, errorChannel]] of Object.entries(providerMemberPolicy)) {
          if (errorChannel === "none") {
            expect(Reflect.get(selected, member)).toBe(Reflect.get(provider, member));
          }
        }
        yield* selected.isAvailable;
        yield* selected.getStatus;
        yield* selected.getVersions;
        yield* selected.apply(plan, { reconcile: true });
        yield* selected.list({});
        yield* selected.inspect(target);
        yield* selected.restart(target);
        yield* selected.run({ image: "test", command: ["true"] });
        yield* Stream.runDrain(selected.runStream({ image: "test", command: ["true"] }));
      }),
    ).pipe(Effect.provide(registryLayer(provider))),
  );
  expect(reads).toBe(0);
});
