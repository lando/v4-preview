import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  type AppPlanBase,
  GlobalConfig,
  type LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import {
  ConfigService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { HostProviderOverride } from "../../src/providers/host-provider.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

export const providerId = ProviderId.make("test");

/** Capabilities that realize a supervised stop signal, so only the purpose decides whether it is refused. */
export const stopKnobCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native" as const,
  composeKnobs: { supported: ["stop_signal" as const] },
};

export const supervisedStopService = {
  type: "python:3.12",
  home: false as const,
  command: "python -m http.server",
  stop_signal: "SIGCHLD",
} as const;

export const supervisedStopDocument = (input: {
  readonly name: string;
  readonly services?: NonNullable<LandofileShape["services"]>;
  readonly remotes?: LandofileShape["remotes"];
}): LandofileShape =>
  ({
    name: input.name,
    agentEnv: false,
    services: {
      [ServiceName.make("app")]: supervisedStopService,
      ...input.services,
    },
    ...(input.remotes === undefined ? {} : { remotes: input.remotes }),
  }) satisfies LandofileShape;

/**
 * A tmp app root whose real AppPlanner sees a supervised service with an undeliverable stop
 * signal. Planning for `create` refuses it; planning for `existing` derives it.
 */
export const makeExistingPlanHarness = async (input: {
  readonly document: LandofileShape;
  readonly yaml?: string;
  readonly providerOverrides?: Partial<RuntimeProviderShape>;
}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-existing-plan-purpose-"));
  if (input.yaml !== undefined) await writeFile(join(root, ".lando.yml"), input.yaml);
  let applied: AppPlanBase | undefined;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    capabilities: stopKnobCapabilities,
    ...input.providerOverrides,
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
    resolveAppliedPlan: () => Effect.succeed(applied),
    readAppliedPlanStrict: () => Effect.succeed(applied),
    appliedPlansFor: () => Effect.succeed(applied === undefined ? [] : [applied]),
    resolveTeardownEvidence: () =>
      Effect.succeed(
        applied === undefined ? { kind: "absent" as const } : { kind: "applied" as const, plan: applied },
      ),
  });
  const paths = makeLandoPaths({
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    userConfRoot: join(root, "conf"),
    systemPluginRoot: join(root, "sys"),
    env: {},
  });
  const global = Schema.decodeUnknownSync(GlobalConfig)({});
  const layer = Layer.mergeAll(
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: compileTestLandofile(input.document, root) }),
    ),
    AppPlannerLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer, Layer.succeed(PathsService, paths)),
      ),
    ),
    BunProcessRunner.layer,
    testEnvironmentResolverLayer,
    PrivateFileAccessService.layer,
    Layer.succeed(
      ConfigService,
      ConfigService.of({ load: Effect.succeed(global), get: (key) => Effect.succeed(global[key]) }),
    ),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(HostProviderOverride, providerId),
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(PathsService, paths),
  );
  return {
    root,
    provider,
    registry,
    paths,
    layer,
    setApplied: (plan: AppPlanBase | undefined) => {
      applied = plan;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
};
