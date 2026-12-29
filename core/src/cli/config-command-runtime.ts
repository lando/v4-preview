import * as GlobalAppServiceLayer from "@lando/engine/global-app/service";
import * as LandofileServiceLayer from "@lando/engine/services/landofile-live";
import { GlobalAppService, LandofileService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { type AppConfigOptions, appConfig, describeAppConfig } from "./commands/app-config.ts";
import { valueFileDebug } from "./commands/config-value-file.ts";
import {
  type GlobalConfigOptions,
  describeGlobalConfig,
  globalConfig,
} from "./commands/meta/global-config.ts";

/**
 * TEMPORARY value-file diagnostic (see valueFileDebug in
 * commands/config-value-file.ts): brackets the write/lint path the Windows
 * stdin hang sits in, after resolve-stdin-complete.
 */
const traced = <A, E, R>(stage: string, subcommand: string, operation: Effect.Effect<A, E, R>) => {
  valueFileDebug(`${stage}-entry`, `subcommand=${subcommand}`);
  return operation.pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => valueFileDebug(`${stage}-exit`, `subcommand=${subcommand} outcome=${exit._tag}`)),
    ),
  );
};

export const runAppConfig = Effect.fnUntraced(function* (options: AppConfigOptions) {
  const subcommand = options.subcommand ?? "view";
  if (options.subcommand === "describe")
    return yield* traced("run-app-config", subcommand, describeAppConfig(options));
  const existing = yield* Effect.serviceOption(LandofileService);
  const operation = appConfig(options);
  return yield* traced(
    "run-app-config",
    subcommand,
    Option.isSome(existing)
      ? operation.pipe(Effect.provideService(LandofileService, existing.value))
      : operation.pipe(Effect.provide(LandofileServiceLayer.layerDefault)),
  );
});

export const runGlobalConfig = Effect.fnUntraced(function* ({ subcommand, ...options }: GlobalConfigOptions) {
  const label = subcommand ?? "view";
  if (subcommand === "describe")
    return yield* traced("run-global-config", label, describeGlobalConfig(options));
  const existing = yield* Effect.serviceOption(GlobalAppService);
  const operation = globalConfig(subcommand === undefined ? options : { ...options, subcommand });
  return yield* traced(
    "run-global-config",
    label,
    Option.isSome(existing)
      ? operation.pipe(Effect.provideService(GlobalAppService, existing.value))
      : operation.pipe(Effect.provide(GlobalAppServiceLayer.layer)),
  );
});
