import { normalize } from "node:path";
import { bundledPluginModules } from "@lando/engine/composition";
import type { BootstrapLevel } from "@lando/engine/runtime/bootstrap";
import type { BootstrapLayerInputs } from "@lando/engine/runtime/bootstrap-layer-support";
import {
  type BootstrapLifecycleTracker,
  makeBootstrapLifecycleTracker,
} from "@lando/engine/runtime/bootstrap-lifecycle";
import { disablePluginsFromColdConfig, normalizeDisablePlugins } from "@lando/engine/runtime/cli-options";
import { installSignalHandlers } from "@lando/engine/runtime/interrupt";
import type { RuntimeLayer, RuntimeLayerFailure } from "@lando/engine/runtime/runtime-layer-factory";
import {
  LandoRuntimeOptions,
  type NormalizedPluginPolicy,
  bootstrapError,
  collectEmbeddingPluginLayers,
  normalizeLibraryRendererMode,
  normalizePluginPolicy,
  resolveRuntimeLogging,
  runtimeConfigInputs,
} from "@lando/engine/runtime/runtime-options";
import { GlobalConfigSnapshot } from "@lando/engine/services/config";
import { acquireColdConfig } from "@lando/paths";
import { resolveHostPath } from "@lando/paths/host-directory";
import { LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import {
  HostEnvironment,
  InteractionService as InteractionServiceTag,
  type PluginRegistry,
  RuntimeCwd,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Result, Schema } from "effect";

import { makeDefaultResolveInteractionDriver, makeInteractionService } from "../interaction/service";
import { getInteractionServiceOverride } from "../interaction/testing-override";
import {
  makeGenerationAppBootstrapLayer,
  makeGenerationHostBootstrapLayer,
  makeGenerationPluginsBootstrapLayer,
} from "./layers/generation";
import {
  type BootstrapServicesByLevel,
  type GuaranteedBootstrapServices,
  makeBootstrapLayer,
  mergeRuntimeWithHostLayers,
} from "./layers/index";
import {
  type MinimalBootstrapServices,
  MinimalRuntimeContext,
  hostShellProcessOverride,
} from "./layers/minimal";
import "./engine-composition";
import {
  CliInvocation,
  type CliInvocationContext,
  processInvocationContext,
  processInvocationDefaults,
} from "./invocation-context";

export { LandoRuntimeOptions } from "@lando/engine/runtime/runtime-options";

type HostLayer = ReturnType<typeof makeGenerationHostBootstrapLayer>;
type GenerationLayer = ReturnType<typeof makeGenerationAppBootstrapLayer>;
type HostPluginsLayer = ReturnType<typeof makeGenerationPluginsBootstrapLayer>;
export type GenerationHostServices = Layer.Success<HostLayer>;
export type AppGenerationServices = Layer.Success<GenerationLayer>;
export type HostPluginsServices = Layer.Success<HostPluginsLayer>;
export type AppRuntimeServices = BootstrapServicesByLevel["app"];

type RuntimeLayerError<TBootstrap extends BootstrapLevel> = TBootstrap extends "none"
  ? never
  : RuntimeLayerFailure;

export interface LandoGenerationRuntime {
  readonly host: HostLayer;
  readonly generation: (input: {
    readonly cwd: string;
    readonly host: Context.Context<MinimalBootstrapServices>;
  }) => GenerationLayer;
  /** The plugins tier without app plugin discovery, for commands that never use an app's plugins. */
  readonly hostPlugins: (input: {
    readonly host: Context.Context<MinimalBootstrapServices>;
  }) => HostPluginsLayer;
  readonly pluginPolicy: NormalizedPluginPolicy;
}

// The retained session acquires its own host config, shared across app generations.
export const makeLandoGenerationRuntime = (
  options: LandoRuntimeOptions,
  { coldConfig: _entryConfig, ...invocation }: CliInvocationContext = processInvocationContext(),
): Result.Result<LandoGenerationRuntime, LandoRuntimeBootstrapError> =>
  Result.map(prepareRuntime({ ...options, bootstrap: "app" }, undefined, invocation), (prepared) => ({
    host: makeGenerationHostBootstrapLayer(prepared.inputs, interactionServiceFor(prepared.options)),
    generation: ({ cwd, host }) =>
      makeGenerationAppBootstrapLayer({
        ...prepared.inputs,
        cwd,
        // Nobody can answer a question during a call.
        projectPlugins: "check",
        lifecycle: makeBootstrapLifecycleTracker(),
        minimalContext: host,
      }),
    hostPlugins: ({ host }) =>
      makeGenerationPluginsBootstrapLayer({
        ...prepared.inputs,
        pluginDiscovery: { ...prepared.inputs.pluginDiscovery, app: false },
        lifecycle: makeBootstrapLifecycleTracker(),
        minimalContext: host,
      }),
    pluginPolicy: prepared.pluginPolicy,
  }));

export interface PreparedRuntime {
  readonly options: LandoRuntimeOptions;
  readonly bootstrap: BootstrapLevel;
  readonly capturedCwd: string;
  readonly pluginPolicy: NormalizedPluginPolicy;
  readonly lifecycle: BootstrapLifecycleTracker;
  readonly embeddingLayers: ReadonlyArray<Layer.Layer<unknown, unknown, unknown>>;
  readonly inputs: BootstrapLayerInputs;
}

/** Decode runtime options into the bootstrap layer inputs shared by every runtime factory. */
export const prepareRuntime = (
  options: unknown,
  snapshot: GlobalConfigSnapshot["Service"] | undefined,
  invocation: CliInvocationContext,
  hostEnv = invocation.env,
): Result.Result<PreparedRuntime, LandoRuntimeBootstrapError> => {
  const decoded = Schema.decodeUnknownResult(LandoRuntimeOptions)(options);

  if (Result.isFailure(decoded)) {
    return Result.fail(bootstrapError("Invalid Lando runtime options.", decoded.failure));
  }

  const requested = runtimeConfigInputs(decoded.success, { ...invocation.env }, invocation.coldConfig);
  let configInputs: BootstrapLayerInputs["configInputs"] =
    snapshot === undefined
      ? requested
      : {
          ...snapshot.inputs,
          ...requested,
          host: requested.host ?? snapshot.inputs.host,
          sources: decoded.success.configSources === undefined ? snapshot.inputs.sources : requested.sources,
          ...(requested.host === undefined ? {} : { rootOverrides: {} }),
          coldConfig: snapshot.coldConfig,
          snapshot,
        };
  // Global `disablePlugins` joins the policy before bootstrap, from the one
  // config acquisition this runtime makes: the snapshot's decoded config when
  // pinned, otherwise the cold acquisition whose handle configInputs carries
  // so the config service reuses it instead of reading sources again. An
  // unreadable config disables nothing here; bootstrap reports the error.
  let configDisables: readonly string[] = [];
  if (snapshot !== undefined) {
    configDisables = normalizeDisablePlugins(snapshot.config.disablePlugins ?? []);
  } else {
    try {
      const cold = acquireColdConfig(configInputs);
      configInputs = { ...configInputs, coldConfig: cold.coldConfig };
      configDisables = disablePluginsFromColdConfig(cold);
    } catch {
      configDisables = [];
    }
  }
  const pluginPolicy = normalizePluginPolicy(decoded.success.plugins, configDisables);
  if (pluginPolicy.discovery.bundled && bundledPluginModules().length === 0) {
    return Result.fail(
      new LandoRuntimeBootstrapError({
        message:
          "Bundled plugin discovery requires importing @lando/core/bundled-plugins before constructing the runtime.",
        stage: "plugins",
        remediation:
          "Import `@lando/core/bundled-plugins` before constructing the runtime (or use the CLI entrypoint that loads bundled plugins).",
      }),
    );
  }
  const capturedCwd = normalize(
    resolveHostPath({
      requestedCwd: decoded.success.cwd ?? invocation.cwd,
      baseCwd: invocation.cwd,
      env: hostEnv,
      platform: process.platform,
    }),
  );
  const lifecycle = makeBootstrapLifecycleTracker();
  const hostLayersResult = collectEmbeddingPluginLayers([
    ...pluginPolicy.layers,
    ...(invocation.serviceLayers ?? []),
  ]);

  if (Result.isFailure(hostLayersResult)) {
    return Result.fail(hostLayersResult.failure);
  }
  const logging = resolveRuntimeLogging(decoded.success);
  return Result.succeed({
    options: decoded.success,
    bootstrap: decoded.success.bootstrap ?? "app",
    capturedCwd,
    pluginPolicy,
    lifecycle,
    embeddingLayers: hostLayersResult.success,
    inputs: {
      runtimeLayerFactory: { make: makeLandoRuntime, makeProviderInventory },
      lifecycle,
      loggerMode: logging.loggerMode,
      logLevel: logging.logLevel,
      structured: logging.structured,
      writeDiagnosticLine: (line) => {
        invocation.io.writeStderr(`${line}\n`);
      },
      stderrIsTTY: invocation.io.isTTY === true,
      rendererMode: normalizeLibraryRendererMode(
        decoded.success.renderer ?? decoded.success.config?.defaultRenderer,
      ),
      telemetryEnabled: decoded.success.telemetry ?? decoded.success.config?.telemetry?.enabled ?? false,
      pluginDiscovery: pluginPolicy.discovery,
      pluginLayers: hostLayersResult.success,
      ...(invocation.providerRegistry === undefined
        ? {}
        : { runtimeProviderRegistry: invocation.providerRegistry }),
      pluginManifests: pluginPolicy.manifests,
      externalImports: pluginPolicy.externalImports,
      cwd: capturedCwd,
      ...(decoded.success.projectHostApproval === undefined
        ? {}
        : { projectHostApproval: decoded.success.projectHostApproval }),
      ...(invocation.projectApprovalPrompt === undefined
        ? {}
        : { projectApprovalPrompt: invocation.projectApprovalPrompt }),
      ...(invocation.explicitlyTrustedProjectRoot === undefined
        ? {}
        : { explicitlyTrustedProjectRoot: invocation.explicitlyTrustedProjectRoot }),
      // The command line asks before it builds a runtime, so only a host's callback is asked here.
      projectPlugins:
        invocation.projectPlugins ?? (decoded.success.projectHostApproval === undefined ? "check" : "ask"),
      ...(invocation.trustScratch === undefined ? {} : { trustScratch: invocation.trustScratch }),
      ...(invocation.projectApprovalRootPin === undefined
        ? {}
        : { projectApprovalRootPin: invocation.projectApprovalRootPin }),
      ...(invocation.privateFileAccess === undefined
        ? {}
        : { privateFileAccess: invocation.privateFileAccess }),
      configInputs,
    },
  });
};

export const interactionServiceFor = (options: LandoRuntimeOptions) =>
  Layer.succeed(
    InteractionServiceTag,
    getInteractionServiceOverride() ??
      makeInteractionService({
        defaultMode: options.interaction ?? "non-interactive",
        resolveDriver: makeDefaultResolveInteractionDriver(),
      }),
  );

const signalHandlersLayer = Layer.effectDiscard(
  Effect.withFiber((fiber) => installSignalHandlers({ fiber })),
);

type SelectedBootstrap<Options extends LandoRuntimeOptions> = Options extends unknown
  ? "bootstrap" extends keyof Options
    ? Exclude<Options["bootstrap"], undefined> | (undefined extends Options["bootstrap"] ? "app" : never)
    : "app"
  : never;

type BootstrapRuntimeLayer<Level extends BootstrapLevel> = Layer.Layer<
  GuaranteedBootstrapServices<Level>,
  RuntimeLayerError<Level>
>;

export function makeLandoRuntime<Options extends LandoRuntimeOptions>(
  options: Options,
  snapshot?: GlobalConfigSnapshot["Service"],
): BootstrapRuntimeLayer<SelectedBootstrap<NoInfer<Options>>>;
export function makeLandoRuntime(options: unknown): RuntimeLayer;
export function makeLandoRuntime(options: unknown, snapshot?: GlobalConfigSnapshot["Service"]): RuntimeLayer {
  const host = processInvocationContext();
  return Layer.unwrap(
    Effect.gen(function* () {
      const invocation = yield* CliInvocation;
      const captured = invocation === processInvocationDefaults ? host : invocation;
      const hostEnv = (yield* HostEnvironment) ?? captured.env;
      return buildLandoRuntime(options, snapshot, captured, hostEnv);
    }),
  );
}

const makeProviderInventory = (
  options: LandoRuntimeOptions,
  snapshot?: GlobalConfigSnapshot["Service"],
): Layer.Layer<RuntimeProviderRegistry | PluginRegistry, unknown> =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (bundledPluginModules().length === 0) {
        yield* Effect.promise(() => import("./bundled-plugins.ts"));
      }
      const invocation = yield* CliInvocation;
      const effectiveInvocation =
        invocation === processInvocationDefaults ? processInvocationContext() : invocation;
      const prepared = prepareRuntime(
        options,
        snapshot,
        effectiveInvocation,
        (yield* HostEnvironment) ?? effectiveInvocation.env,
      );
      if (Result.isFailure(prepared)) return yield* Effect.fail(prepared.failure);
      const configInputs = prepared.success.inputs.configInputs;
      const inherited = snapshot && Option.getOrUndefined(yield* Effect.serviceOption(MinimalRuntimeContext));
      const acquisition = inherited && acquireColdConfig(configInputs);
      const minimalContext =
        inherited && Context.get(inherited, GlobalConfigSnapshot).coldConfig === acquisition?.coldConfig
          ? inherited
          : undefined;
      const { makeProviderInventoryLayer } = yield* Effect.promise(() => import("./layers/provider.ts"));
      return makeProviderInventoryLayer({
        ...prepared.success.inputs,
        ...(acquisition && { configInputs: { ...configInputs, coldConfig: acquisition.coldConfig } }),
        ...(minimalContext === undefined ? {} : { minimalContext }),
      });
    }),
  );

function buildLandoRuntime(
  options: unknown,
  snapshot: GlobalConfigSnapshot["Service"] | undefined,
  invocation: CliInvocationContext,
  hostEnv: Readonly<Record<string, string | undefined>>,
): RuntimeLayer {
  const prepared = prepareRuntime(options, snapshot, invocation, hostEnv);
  if (Result.isFailure(prepared)) return Layer.effectDiscard(Effect.fail(prepared.failure));
  const { options: decoded, bootstrap, capturedCwd, lifecycle, embeddingLayers, inputs } = prepared.success;
  const baseLayer = makeBootstrapLayer(bootstrap, inputs);

  const baseHostLayers: ReadonlyArray<Layer.Layer<never, unknown, unknown>> = [
    Layer.succeed(RuntimeCwd, capturedCwd),
    Layer.succeed(HostEnvironment, hostEnv),
    interactionServiceFor(decoded),
    ...(bootstrap === "none" || bootstrap === "minimal" ? embeddingLayers : []),
    ...(bootstrap === "none" ? [] : [hostShellProcessOverride]),
  ];
  const hostLayers =
    decoded.installSignalHandlers === true ? [...baseHostLayers, signalHandlersLayer] : baseHostLayers;
  // The assembled graph includes dynamically supplied host layers.
  return mergeRuntimeWithHostLayers(baseLayer, hostLayers, bootstrap, lifecycle) as RuntimeLayer;
}
