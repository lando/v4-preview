import { expect, test } from "bun:test";
import { StartFailureLogRedactor } from "@lando/container-runtime/redact";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { RedactionService } from "@lando/redaction/service";
import { PluginLoadError, ServiceStartError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { PluginManifest, appliedPlanRecord } from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ContainerHelperAssets,
  Downloader,
  HostEnvironment,
  ManagedFileService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Layer, Option, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { startApp } from "../../src/operations/start.ts";
import { makeRuntimeProviderRegistry } from "../../src/providers/registry.ts";
import { makeTestDownloader } from "../../src/testing/downloader.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const registryLayerFor = (harness: ReturnType<typeof makeHarness>) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/log-redaction-provider",
    version: "1.0.0",
    api: 4,
    contributes: { providers: [plan.provider] },
  });
  const module: LandoPluginModule = {
    name: manifest.name,
    manifest,
    runtimeProviders: new Map([
      [
        plan.provider,
        {
          id: plan.provider,
          appliedPlans: () => Effect.succeed([]),
          appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
          readAppliedPlanStrict: () => Effect.succeed(undefined),
          make: () => harness.selectProvider(),
        },
      ],
    ]),
  };
  const unsupported = (name: string) =>
    Effect.fail(
      new PluginLoadError({
        message: "unused",
        pluginName: name,
        remediation: "Install or register the plugin, then retry.",
      }),
    );
  const dependencies = Layer.mergeAll(
    harness.layer,
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed([manifest]),
        load: unsupported,
        loadServiceType: unsupported,
        loadServiceFeature: unsupported,
        loadAppFeature: unsupported,
      }),
    ),
    Layer.succeed(Downloader, Effect.runSync(makeTestDownloader()).service),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null)))),
    ),
    Layer.succeed(
      ContainerHelperAssets,
      ContainerHelperAssets.of({
        locate: () => Effect.die("unused helper"),
        resolve: () => Effect.die("unused helper"),
      }),
    ),
    Layer.succeed(ManagedFileService, Effect.runSync(makeTestManagedFileStore()).service),
    Layer.succeed(
      AppPlanSanitizer,
      AppPlanSanitizer.of({ sanitizeForPersistence: (value) => appliedPlanRecord(value) }),
    ),
  );
  return makeRuntimeProviderRegistry([module], {
    enforce: async () => undefined,
    verify: async () => undefined,
  }).pipe(Layer.provide(dependencies));
};

test("start supplies a canonical redactor with registered plan secrets to provider apply", async () => {
  const password = "opaque-start-log-password";
  const plannedApp = {
    ...plan,
    services: { [web.name]: { ...web, environment: { DATABASE_PASSWORD: password } } },
  };
  let captured: string | undefined;
  const harness = makeHarness({
    plannedApp,
    applyEffect: Effect.gen(function* () {
      const redactorFor = Option.getOrThrow(yield* Effect.serviceOption(StartFailureLogRedactor));
      const redactor = yield* redactorFor({ authoritativeTokens: ["log-pass"], wholeTokenValues: ["short"] });
      captured = redactor.redactString(`failed with ${password}, log-pass, short, shorter`);
      return { changed: true };
    }),
  });

  await Effect.runPromise(
    startApp(
      {},
      {
        plan: plannedApp,
        root: plannedApp.root,
        app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
      },
    ).pipe(Effect.provide(registryLayerFor(harness)), Effect.provide(harness.layer)),
  );

  expect(captured).toBe("failed with [redacted], [redacted], [redacted], shorter");
});

test("selected provider apply redacts new plan and resolved environment secrets without start", async () => {
  const password = "opaque-restart-log-password";
  const resolved = "opaque-resolved-log-password";
  let captured: string | undefined;
  const harness = makeHarness({
    applyEffect: Effect.gen(function* () {
      const redactorFor = Option.getOrThrow(yield* Effect.serviceOption(StartFailureLogRedactor));
      const redactor = yield* redactorFor({ authoritativeTokens: ["log-pass"], wholeTokenValues: ["short"] });
      captured = redactor.redactString(`failed with ${password} and ${resolved}, log-pass, short, shorter`);
      return { changed: true };
    }),
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const redaction = yield* RedactionService;
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry.select(plan);
      return yield* Effect.scoped(
        provider.apply(
          {
            ...plan,
            services: { [web.name]: { ...web, environment: { DATABASE_PASSWORD: password } } },
          },
          {
            reconcile: false,
            resolveServiceEnvironment: () =>
              redaction.registerValues([resolved]).pipe(Effect.as({ DATABASE_PASSWORD: resolved })),
          },
        ),
      );
    }).pipe(Effect.provide(registryLayerFor(harness)), Effect.provide(harness.layer)),
  );

  expect(captured).toBe("failed with [redacted] and [redacted], [redacted], [redacted], shorter");
});

// The provider boundary redacts the finished error again, with the environment the provider was selected
// under. A secret only that environment has must not reach it with a piece already replaced.
test.each([
  ["another environment", { ASSET_TOKEN: "walnut-omega" }],
  ["an environment without it", {}],
])("a failed start under %s leaves no part of a secret the selection knew", async (_label, applyEnv) => {
  const secret = "alpha-walnut-omega-7731";
  const harness = makeHarness({
    applyEffect: Effect.gen(function* () {
      const redactorFor = Option.getOrThrow(yield* Effect.serviceOption(StartFailureLogRedactor));
      const redactor = yield* redactorFor({ authoritativeTokens: ["omega"], wholeTokenValues: [] });
      return yield* new ServiceStartError({
        providerId: plan.provider,
        service: web.name,
        operation: "bringUp.start",
        message: "The container start failed.",
        remediation: "Fix it.",
        logTail: {
          service: web.name,
          lines: [redactor.redactString(`got ${secret}, walnut`)],
          truncated: false,
        },
      });
    }),
  });

  const error = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry
        .select(plan)
        .pipe(Effect.provideService(HostEnvironment, { DEPLOY_TOKEN: secret }));
      return yield* Effect.scoped(provider.apply(plan, { reconcile: false })).pipe(
        Effect.provideService(HostEnvironment, applyEnv),
        Effect.flip,
      );
    }).pipe(Effect.provide(registryLayerFor(harness)), Effect.provide(harness.layer)),
  );

  expect(error).toMatchObject({ _tag: "ServiceStartError" });
  expect(JSON.stringify(error)).not.toMatch(/alpha|7731/u);
});

test("a host value too weak to be a credential stays readable in a failed start's log", async () => {
  const weak = { DB_PASSWORD: "root", APP_SECRET: "true" };
  let shown: string | undefined;
  const harness = makeHarness({
    applyEffect: Effect.gen(function* () {
      const redactorFor = Option.getOrThrow(yield* Effect.serviceOption(StartFailureLogRedactor));
      const redactor = yield* redactorFor({ authoritativeTokens: [], wholeTokenValues: [] });
      shown = redactor.redactString("chown root:root /data; debug: true");
      return { changed: true };
    }),
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* registry.select(plan);
      yield* Effect.scoped(provider.apply(plan, { reconcile: false }));
    }).pipe(
      Effect.provideService(HostEnvironment, weak),
      Effect.provide(registryLayerFor(harness)),
      Effect.provide(harness.layer),
    ),
  );

  expect(shown).toBe("chown root:root /data; debug: true");
});
