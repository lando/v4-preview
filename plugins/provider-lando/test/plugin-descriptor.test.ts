import { describe, expect, test } from "bun:test";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestDownloader } from "@lando/engine/testing/downloader";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { type LandoPluginContext, definePlugin } from "@lando/sdk/plugins";
import { AbsolutePath, ProviderId, appliedPlanRecord } from "@lando/sdk/schema";
import { AppPlanSanitizer, ContainerHelperAssets, Downloader, PathsService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import packageJson from "../package.json";
import { manifest, plugin } from "../src/index.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const contributionId = (entry: string | { readonly id: string }): string =>
  typeof entry === "string" ? entry : entry.id;

describe("provider-lando plugin descriptor", () => {
  test("declares the manifest provider factory when loaded", () => {
    // Given: provider-lando's decoded plugin manifest.
    const expectedProviderIds = (manifest.contributes?.providers ?? []).map(contributionId);

    // When: the exported descriptor is inspected by the plugin loader.
    const runtimeProviderIds = Array.from(plugin.runtimeProviders?.keys() ?? [], String);
    const runtimeProvider = plugin.runtimeProviders?.get(
      ProviderId.make(expectedProviderIds[0] ?? "missing"),
    );

    // Then: its identity and runtime-provider contribution exactly match the manifest.
    expect(plugin.name).toBe(manifest.name);
    expect(runtimeProviderIds).toEqual(expectedProviderIds);
    expect(typeof runtimeProvider?.make).toBe("function");
    expect(definePlugin(plugin)).toBe(plugin);
  });

  test("contributes managed runtime host teardown and the uninstall steps for its host changes", () => {
    // Given: provider-lando's exported plugin descriptor.

    // When: host maintenance contributions are inspected.
    const maintainers = plugin.hostMaintainers?.map((maintainer) => [
      maintainer.id,
      maintainer.teardown !== undefined,
      maintainer.uninstall !== undefined,
    ]);

    // Then: one teardown for the runtime service, one uninstall maintainer for setup's host changes.
    expect(maintainers).toEqual([
      ["lando-runtime-service", true, false],
      ["provider-lando", false, true],
    ]);
  });

  test("contributes WSL mount, managed socket path, runtime dir base, container cgroup, and runtime currency doctor checks", () => {
    // Given: provider-lando's exported plugin descriptor.

    // When: doctor contributions are inspected.
    const doctorCheckIds = plugin.doctorChecks?.map((check) => check.id);

    expect(doctorCheckIds).toEqual([
      "wsl-root-mount-propagation",
      "managed-runtime-socket-path",
      "managed-runtime-dir-base",
      "managed-runtime-container-cgroups",
      "managed-runtime-current",
    ]);
  });

  test("builds the existing provider availability and setup surface when services are provided", async () => {
    // Given: the SDK services required by a runtime-provider factory and plugin-scoped state.
    const paths = makeLandoPaths({ userDataRoot: "/tmp/provider-lando-plugin-descriptor" });
    const downloader = Effect.runSync(makeTestDownloader()).service;
    const stateStore = makeTestStateStore().service;
    const httpClient = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
    );
    const ctx: LandoPluginContext = {
      id: manifest.name,
      managedFiles: { pluginId: manifest.name },
      stateStore: makePluginStateStore(
        stateStore,
        AbsolutePath.make("/tmp/provider-lando-plugin-descriptor/state"),
        ownerOnlyFileAccess,
      ),
      httpClient,
      events: { publishRender: () => Effect.void },
    };
    const services = Layer.mergeAll(
      Layer.succeed(PathsService, PathsService.of(paths)),
      Layer.succeed(Downloader, Downloader.of(downloader)),
      Layer.succeed(
        ContainerHelperAssets,
        ContainerHelperAssets.of({
          locate: () => Effect.die("unused helper"),
          resolve: () => Effect.die("unused helper"),
        }),
      ),
      Layer.succeed(
        AppPlanSanitizer,
        AppPlanSanitizer.of({ sanitizeForPersistence: (plan) => appliedPlanRecord(plan) }),
      ),
    );
    const runtimeProvider = plugin.runtimeProviders?.values().next().value;
    if (runtimeProvider === undefined) throw new Error("expected provider-lando runtime contribution");

    // When: the descriptor factory is evaluated with those services.
    const provider = await Effect.runPromise(runtimeProvider.make(ctx).pipe(Effect.provide(services)));
    const available = await Effect.runPromise(provider.isAvailable);

    // Then: it exposes the same available provider and setup entry points as makeRuntimeProvider.
    expect(provider.id).toBe("lando");
    expect(provider.version).toBe(packageJson.version);
    expect(await Effect.runPromise(provider.getVersions)).toEqual({ provider: packageJson.version });
    expect(available).toBe(true);
    expect(typeof provider.planHostChanges).toBe("function");
    expect(typeof provider.setup).toBe("function");
  });
});
