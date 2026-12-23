import { normalizeHostPlatform } from "@lando/paths";
import type { LoadScopedLandofile, ToolingTaskShape } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { resolveAppIdentity } from "./app-identity.ts";
import { declaredCapabilitiesFrom } from "./capability-source.ts";
import { readAppDataIdentity } from "./data-identity.ts";
import { plannerServices, resolveLandofileForLint } from "./event-set.ts";

/**
 * The tasks a project's service types add, exactly as planning resolves them, without contacting a
 * provider. A project that cannot be resolved cannot be planned either, so it runs none of them.
 */
export const contributedTooling = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
): Effect.fn.Return<Readonly<Record<string, ToolingTaskShape>>> {
  const registry = yield* Effect.serviceOption(PluginRegistry);
  if (Option.isNone(registry)) return {};
  return yield* Effect.gen(function* () {
    const services = yield* plannerServices;
    const { appRoot } = landofile.context;
    const recorded = yield* readAppDataIdentity(yield* resolveAppIdentity(appRoot));
    const declared = declaredCapabilitiesFrom(
      services.pluginRegistry,
      services.pathsService?.platform ?? normalizeHostPlatform(),
    );
    const resolved = yield* resolveLandofileForLint({
      ...services,
      landofile,
      ...(recorded?.name === undefined ? {} : { dataName: recorded.name }),
      placement: (provider) => {
        const capabilities = declared(provider);
        return Effect.succeed(capabilities === undefined ? undefined : { provider, capabilities });
      },
    });
    if (resolved._tag !== "Resolved") return {};
    const { toolingResolution, landofile: document } = resolved.resolution;
    return Object.fromEntries(
      Object.entries(toolingResolution.tasks).filter(
        ([name]) => !Object.hasOwn(document.tooling ?? {}, name),
      ),
    );
  }).pipe(
    Effect.provideService(PluginRegistry, registry.value),
    Effect.orElseSucceed(() => ({})),
  );
});
