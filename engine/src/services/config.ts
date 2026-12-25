import {
  type ColdConfigSnapshot,
  acquireColdConfig,
  makeLandoPathsFromRoots,
  resolveHostHome,
  resolveLandoRootsFromSources,
} from "@lando/paths";
import { ConfigError } from "@lando/sdk/errors";
import type { GlobalConfig, LandoCommandWarning } from "@lando/sdk/schema";
import { ConfigService, type LandoPaths, PathsService } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, Result } from "effect";
import { type ConfigDecoderInputs, configCommandIds } from "../config/config-command-ids.ts";
import { decodeGlobalConfigSources } from "../config/global-config.ts";
import { withConfigRootResolution } from "../config/roots.ts";

export class GlobalConfigSources extends Context.Service<
  GlobalConfigSources,
  ConfigDecoderInputs & {
    readonly snapshot?: typeof GlobalConfigSnapshot.Service;
    readonly coldConfig?: ColdConfigSnapshot;
  }
>()("@lando/engine/GlobalConfigSources") {}
/** Config that setup has settled on for its later steps, which would otherwise read what it started with. */
export const GlobalConfigOverride = Context.Reference<GlobalConfig | undefined>(
  "@lando/engine/GlobalConfigOverride",
  { defaultValue: () => undefined },
);
export class GlobalConfigSnapshot extends Context.Service<
  GlobalConfigSnapshot,
  {
    readonly config: GlobalConfig;
    readonly coldConfig: ColdConfigSnapshot;
    readonly inputs: ConfigDecoderInputs;
    readonly paths: LandoPaths;
    readonly warnings: readonly LandoCommandWarning[];
    readonly takeWarnings: Effect.Effect<readonly LandoCommandWarning[]>;
  }
>()("@lando/engine/GlobalConfigSnapshot") {}

export interface HostConfigReadPolicy {
  /** Environment for overrides and `${VAR}` expansion; empty when the runtime disables environment sources. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  /** False when the runtime disables user configuration files. */
  readonly user: boolean;
}

/** How host-side readers of user tool configuration honor this runtime's configuration-source policy. */
export const hostConfigReadPolicy: Effect.Effect<HostConfigReadPolicy | undefined> = Effect.gen(function* () {
  const captured = yield* Effect.serviceOption(GlobalConfigSources);
  if (Option.isNone(captured)) return undefined;
  const { env, sources, rootOverrides } = captured.value;
  return {
    env: sources.env ? env : {},
    home: resolveHostHome({ ...rootOverrides, env: rootOverrides?.env ?? env }),
    user: sources.user,
  };
});

/** `env` as proxy and CA resolution may read it: empty when the runtime disables environment sources. */
export const trustEnvironment = Effect.fnUntraced(function* (
  env: Readonly<Record<string, string | undefined>>,
) {
  const captured = yield* Effect.serviceOption(GlobalConfigSources);
  return Option.isSome(captured) && !captured.value.sources.env ? {} : env;
});

const snapshotContext = (snapshot: typeof GlobalConfigSnapshot.Service) => {
  const load = Effect.gen(function* () {
    return (yield* GlobalConfigOverride) ?? snapshot.config;
  });
  return Context.make(
    ConfigService,
    ConfigService.of({ load, get: (key) => Effect.map(load, (config) => config[key]) }),
  ).pipe(Context.add(GlobalConfigSnapshot, snapshot), Context.add(PathsService, snapshot.paths));
};

export const layerFromSources = Layer.effectContext(
  Effect.gen(function* () {
    const { snapshot: prior, coldConfig: candidate, ...captured } = yield* GlobalConfigSources;
    const {
      layers: sources,
      merged,
      platform,
      coldConfig,
    } = yield* Effect.try({
      try: () => acquireColdConfig({ ...captured, coldConfig: candidate ?? prior?.coldConfig }),
      catch: (cause) =>
        cause instanceof ConfigError
          ? cause
          : new ConfigError({
              message: "Failed to load global config.",
              cause,
              remediation: "Run `lando config validate` and repair the reported keys, then retry.",
            }),
    });
    if (prior?.coldConfig === coldConfig) return snapshotContext(prior);
    const decoded = decodeGlobalConfigSources(sources, {
      excessKeys: "warn",
      ...(yield* configCommandIds(sources, captured, "warn")),
    });
    if (Result.isFailure(decoded)) return yield* Effect.fail(decoded.failure);
    const { config: loaded, warnings } = decoded.success;
    let warningsPending = true;
    const snapshot = GlobalConfigSnapshot.of({
      config: loaded,
      coldConfig,
      inputs: captured,
      paths: yield* withConfigRootResolution(() =>
        makeLandoPathsFromRoots(resolveLandoRootsFromSources(sources, undefined, merged), platform),
      ),
      warnings,
      takeWarnings: Effect.sync(() => {
        if (!warningsPending) return [];
        warningsPending = false;
        return warnings;
      }),
    });
    return snapshotContext(snapshot);
  }),
);

export const layerWith = (inputs: typeof GlobalConfigSources.Service) =>
  layerFromSources.pipe(Layer.provideMerge(Layer.succeed(GlobalConfigSources, inputs)));

export const layer = Layer.suspend(() =>
  layerWith({ env: { ...process.env }, sources: { user: true, env: true } }),
);
