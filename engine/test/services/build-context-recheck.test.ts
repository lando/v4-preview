import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { makeLandoPaths } from "@lando/paths";
import { ProviderId } from "@lando/sdk/schema";
import { BuildOrchestrator, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import * as Builder from "../../src/services/build-orchestrator.ts";
import * as Events from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { planApp } from "../plan-app.ts";

let temp = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-build-context-")));
  for (const folder of ["project", "outside", "elsewhere"]) {
    await mkdir(join(temp, folder));
    await Bun.write(join(temp, folder, "Dockerfile"), "FROM alpine:3.22\n");
  }
});
afterEach(() => rm(temp, { recursive: true, force: true }));

test("an image is not built from a folder that a container pointed elsewhere after the approval", async () => {
  const link = join(temp, "project/linked");
  const landofile = join(temp, "project/.lando.yml");
  await symlink(join(temp, "outside"), link);
  await Bun.write(
    landofile,
    "name: build-context\nservices:\n  web:\n    type: compose\n    build: ./linked\n",
  );
  const built: string[] = [];
  const provider = {
    ...TestRuntimeProvider,
    capabilities: { ...TestRuntimeProvider.capabilities, artifactBuild: true },
    buildArtifact: (spec: Parameters<typeof TestRuntimeProvider.buildArtifact>[0]) =>
      Effect.andThen(
        Effect.sync(() => built.push(String(spec.service))),
        TestRuntimeProvider.buildArtifact(spec),
      ),
  };
  const store = Layer.succeed(StateStore, makeTestStateStore().service);
  const approvals = projectApprovalLayer(undefined, () => Effect.succeed(true)).pipe(Layer.provide(store));
  /** Starts a new project store each time, so that no image is reused. */
  const build = (whenAnnounced: () => Promise<unknown>) => {
    const dependencies = Layer.mergeAll(
      Events.layer,
      store,
      Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: join(temp, crypto.randomUUID()) })),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make(provider.id)]),
          select: () => Effect.succeed(provider),
        }),
      ),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const plan = yield* planApp(
          {
            purpose: "create",
            landofile: yield* loadLandofileFile(landofile),
            providerCapabilities: provider.capabilities,
          },
          Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, approvals),
        );
        return yield* BuildOrchestrator.use((builder) => builder.build(plan, { refresh: true })).pipe(
          Effect.provideService(Events.EventPublicationObserver, (event) =>
            event._tag === "pre-build" ? Effect.promise(whenAnnounced) : Effect.void,
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(approvals, Builder.layer.pipe(Layer.provide(dependencies)))),
        Effect.result,
      ),
    );
  };

  expect(Result.isSuccess(await build(async () => {}))).toBe(true);
  expect(built).toEqual(["web"]);

  const refused = await build(async () => {
    await rm(link);
    await symlink(join(temp, "elsewhere"), link);
  });
  expect(Result.getFailure(refused)).toMatchObject({
    value: { _tag: "HostApprovalRequiredError", items: [{ kind: "build-context" }] },
  });
  expect(built).toEqual(["web"]);
});
