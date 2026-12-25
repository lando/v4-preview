import { expect, test } from "bun:test";
import { makeRuntimeProviderRegistry } from "@lando/engine/providers/registry";
import { withProviderSelectionScope } from "@lando/engine/providers/selection-cache";
import { makeTestDownloader } from "@lando/engine/testing/downloader";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeTestManagedFileStore } from "@lando/managed-file/testing";
import { McpCommandExecutor } from "@lando/mcp/port";
import { makeLandoPaths } from "@lando/paths";
import * as RedactionLayer from "@lando/redaction/service";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { PluginLoadError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { GlobalConfig, PluginManifest, ProviderId, appliedPlanRecord } from "@lando/sdk/schema";
import {
  AppPlanSanitizer,
  ConfigService,
  ContainerHelperAssets,
  Downloader,
  ManagedFileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Exit, Layer, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as McpExecutor from "../../src/mcp-command-executor.ts";

test("MCP tool calls under an outer command scope start a fresh provider selection scope and observe engine restarts", async () => {
  // Given a long-lived registry and the real MCP command executor running inside an outer command scope.
  const providerId = ProviderId.make("podman");
  let makeCount = 0;
  let generation = "gen-1";
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/podman",
    version: "1.0.0",
    api: 4,
    contributes: { providers: ["podman"] },
  });
  const modules: readonly LandoPluginModule[] = [
    {
      name: manifest.name,
      manifest,
      runtimeProviders: new Map([
        [
          providerId,
          {
            id: providerId,
            appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
            readAppliedPlanStrict: () => Effect.succeed(undefined),
            make: () =>
              Effect.sync(() => {
                makeCount += 1;
                return {
                  ...TestRuntimeProvider,
                  id: "podman",
                  engineIdentity: engineIdentityFor(
                    ["podman", "host", `/store/${generation}`],
                    "unix:///podman.sock",
                  ),
                };
              }),
          },
        ],
      ]),
    },
  ];
  const config = Schema.decodeUnknownSync(GlobalConfig)({ defaultProviderId: "podman" });
  const load = Effect.succeed(config);
  const unsupported = (name: string) =>
    Effect.fail(
      new PluginLoadError({
        message: "unused",
        pluginName: name,
        remediation: "Install or register the plugin, then retry.",
      }),
    );
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load, get: (key) => Effect.map(load, (value) => value[key]) }),
    ),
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
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: "/tmp/mcp-scope" })),
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(
      AppPlanSanitizer,
      AppPlanSanitizer.of({ sanitizeForPersistence: (value) => appliedPlanRecord(value) }),
    ),
  );
  const registryLayer = makeRuntimeProviderRegistry(modules, {
    enforce: async () => undefined,
    verify: async () => undefined,
  }).pipe(Layer.provide(dependencies));
  const fullLayer = Layer.mergeAll(
    registryLayer,
    McpExecutor.layer.pipe(Layer.provide(RedactionLayer.RedactionService.layer)),
  );

  // When two MCP tool calls run under an outer command scope with an engine restart between them.
  const outcome = await Effect.runPromise(
    withProviderSelectionScope(
      Effect.gen(function* () {
        const executor = yield* McpCommandExecutor;
        const registry = yield* RuntimeProviderRegistry;
        const toolCall = Effect.gen(function* () {
          const first = yield* registry.select(providerId);
          const second = yield* registry.select(providerId);
          return {
            first: first.engineIdentity?.fingerprint,
            second: second.engineIdentity?.fingerprint,
            makeCount,
          };
        });
        const callOne = yield* executor.execute(toolCall, {
          commandId: "app:info",
          argv: [],
          args: {},
          flags: {},
        });
        generation = "gen-2";
        const callTwo = yield* executor.execute(toolCall, {
          commandId: "app:info",
          argv: [],
          args: {},
          flags: {},
        });
        return { callOne, callTwo };
      }),
    ).pipe(Effect.provide(fullLayer)),
  );

  // Then each tool call constructed the provider once, and the second call observed the restarted engine.
  expect(Exit.isSuccess(outcome.callOne)).toBe(true);
  expect(Exit.isSuccess(outcome.callTwo)).toBe(true);
  if (!Exit.isSuccess(outcome.callOne) || !Exit.isSuccess(outcome.callTwo)) return;
  if (outcome.callOne.value._tag !== "success" || outcome.callTwo.value._tag !== "success") {
    throw new TypeError("expected successful MCP tool calls");
  }
  expect(outcome.callOne.value.value.makeCount).toBe(1);
  expect(outcome.callOne.value.value.first).toBe(outcome.callOne.value.value.second);
  expect(outcome.callTwo.value.value.makeCount).toBe(2);
  expect(outcome.callTwo.value.value.first).not.toBe(outcome.callOne.value.value.first);
  expect(outcome.callTwo.value.value.first).toBe(outcome.callTwo.value.value.second);
});
