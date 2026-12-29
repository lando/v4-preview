import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { resolveWorktreeStart } from "../../src/operations/worktree-profile.ts";
import { layerWith } from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import { layer as plannerLayer } from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const providerId = ProviderId.make("test");
const runtime = makeTestRuntimeProvider();
const registry = makeTestRuntimeProviderRegistry({
  list: Effect.succeed([providerId]),
  select: () =>
    Effect.succeed({
      ...runtime,
      id: providerId,
      capabilities: { ...runtime.capabilities, composeServiceFields: { supported: ["labels", "configs"] } },
    }),
});

const runSelection = async (profiles: readonly string[]) => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-profile-"))));
  const planner = plannerLayer.pipe(
    Layer.provide(
      Layer.mergeAll(layerWith({ app: false, user: false }, bundledPluginModules()), pathsServiceLayer()),
    ),
  );
  const service = { type: "lando", image: "alpine:3", home: false };
  try {
    return await Effect.runPromise(
      resolveWorktreeStart(root, profiles).pipe(
        Effect.provideService(LandofileService, {
          discover: compileTestLandofile(
            {
              name: "profile-worktree",
              provider: providerId,
              services: {
                worker: service,
                reports: { ...service, profiles: ["reporting"] },
                debugger: { ...service, profiles: ["debug"] },
              },
            },
            root,
          ),
        }),
        Effect.provide(planner),
        Effect.provideService(HostProviderOverride, providerId),
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.result,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("worktree activation selects only always-on and requested services on a native provider", async () => {
  const result = await runSelection(["reporting"]);
  if (result._tag === "Failure") throw result.failure;
  expect(result.success?.services?.map(String).sort()).toEqual(["reports", "worker"]);
});

test("worktree activation refuses a profile that no service declares", async () => {
  const result = await runSelection(["typo"]);
  expect(result._tag === "Failure" ? result.failure._tag : result._tag).toBe("AppWorktreeError");
  expect(result._tag === "Failure" && "reason" in result.failure ? result.failure.reason : undefined).toBe(
    "unknown-profile",
  );
});
