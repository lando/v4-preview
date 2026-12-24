import { normalizeHostPlatform } from "@lando/paths";
import type { LoadScopedLandofile, ToolingTaskShape } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { resolveAppIdentity } from "./app-identity.ts";
import { declaredCapabilitiesFrom } from "./capability-source.ts";
import { readAppDataIdentity } from "./data-identity.ts";
import { type ResolvedLandofile, plannerServices, resolveLandofileForLint } from "./event-set.ts";

/** The tasks service types add to a resolved project, without the ones the project declares itself. */
export const contributedTasks = ({
  toolingResolution,
  landofile,
}: Pick<ResolvedLandofile, "toolingResolution" | "landofile">): Readonly<Record<string, ToolingTaskShape>> =>
  Object.fromEntries(
    Object.entries(toolingResolution.tasks).filter(([name]) => !Object.hasOwn(landofile.tooling ?? {}, name)),
  );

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
    return resolved._tag === "Resolved" ? contributedTasks(resolved.resolution) : {};
  }).pipe(
    Effect.provideService(PluginRegistry, registry.value),
    Effect.orElseSucceed(() => ({})),
  );
});
