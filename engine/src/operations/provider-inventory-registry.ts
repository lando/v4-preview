import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { CacheError, LandoCommandError, causeMessage } from "@lando/sdk/errors";
import { HostEnvironment, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import { cliRuntimeOptions } from "../runtime/cli-options.ts";
import { RuntimeLayerFactory } from "../runtime/runtime-layer-factory.ts";
import type { LandoRuntimeOptions } from "../runtime/runtime-options.ts";
import { GlobalConfigSnapshot } from "../services/config.ts";

interface ProviderInventoryRegistryOptions {
  readonly commandId: string;
  readonly retryCommand: string;
  readonly plugins?: LandoRuntimeOptions["plugins"];
  readonly userDataRoot?: string;
  readonly userCacheRoot?: string;
}

export const toInventoryCommandError = (commandId: string, cause: unknown): CacheError | LandoCommandError =>
  cause instanceof CacheError || cause instanceof LandoCommandError
    ? cause
    : new LandoCommandError({
        commandId,
        message: causeMessage(cause),
        remediation:
          causeRemediation(cause) ?? "Run `lando doctor` and repair the failing provider, then retry.",
        cause,
      });

export const resolveProviderInventoryRegistry = Effect.fnUntraced(function* (
  options: ProviderInventoryRegistryOptions,
  env: Readonly<Record<string, string | undefined>>,
): Effect.fn.Return<
  Context.Service.Shape<typeof RuntimeProviderRegistry>,
  CacheError | LandoCommandError,
  Scope.Scope
> {
  const provided = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isSome(provided)) return provided.value;

  const factory = yield* Effect.serviceOption(RuntimeLayerFactory);
  if (Option.isNone(factory) || factory.value.makeProviderInventory === undefined) {
    return yield* Effect.fail(
      new LandoCommandError({
        commandId: options.commandId,
        message: "No RuntimeProviderRegistry or provider inventory factory is available.",
        remediation: `Run \`${options.retryCommand}\` through the Lando CLI runtime or provide RuntimeProviderRegistry / RuntimeLayerFactory.`,
      }),
    );
  }
  const existingSnapshot = yield* Effect.serviceOption(GlobalConfigSnapshot);
  const overridesRoot = options.userDataRoot !== undefined || options.userCacheRoot !== undefined;
  const hostSources = Option.isSome(existingSnapshot) ? existingSnapshot.value.inputs.sources : undefined;
  const hostConfig = Option.isSome(existingSnapshot) ? existingSnapshot.value.inputs.host : undefined;
  const mergedHostConfig =
    hostConfig === undefined && !overridesRoot
      ? undefined
      : {
          ...hostConfig,
          ...(options.userDataRoot === undefined ? {} : { userDataRoot: options.userDataRoot }),
          ...(options.userCacheRoot === undefined ? {} : { userCacheRoot: options.userCacheRoot }),
        };
  const inventoryOptions = cliRuntimeOptions(
    {
      bootstrap: "plugins",
      telemetry: false,
      plugins: options.plugins ?? { policy: "discovery" },
      ...(hostSources === undefined ? {} : { configSources: hostSources }),
      ...(mergedHostConfig === undefined ? {} : { config: mergedHostConfig }),
    },
    env,
  );
  const inventoryLayer = factory.value.makeProviderInventory(
    inventoryOptions,
    overridesRoot ? undefined : Option.getOrUndefined(existingSnapshot),
  );
  const built = yield* Layer.build(inventoryLayer).pipe(
    Effect.provideService(HostEnvironment, env),
    mapFailures((cause) => toInventoryCommandError(options.commandId, cause)),
  );
  return Context.get(built, RuntimeProviderRegistry);
});
