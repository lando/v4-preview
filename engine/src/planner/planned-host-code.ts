import { normalizeHostPlatform } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import type { LoadScopedLandofile, ValidationIssuePath, ValidationIssueSource } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { resolveAppIdentity } from "./app-identity.ts";
import { declaredCapabilitiesFrom } from "./capability-source.ts";
import { readAppDataIdentity } from "./data-identity.ts";
import { type ResolvedLandofile, plannerServices, resolveLandofileForLint } from "./event-set.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/** Tooling and events to approve, and where a declaration was authored when the origins do not say. */
export interface HostCodeDocument {
  readonly value: Readonly<Record<string, unknown>>;
  readonly originAt?: (path: ValidationIssuePath) => ValidationIssueSource | undefined;
}

/**
 * A project's tooling and events as its plan holds them: planner-owned expressions evaluated, defaults
 * applied, and the tasks that service types add included. A run digests the plan's own copy, so an
 * approval or a finding must come from this document and not from the loaded one.
 */
export const plannedHostCode = ({
  toolingResolution,
  landofile,
}: Pick<ResolvedLandofile, "toolingResolution" | "landofile">): HostCodeDocument => ({
  value: {
    // Every declared task is in `tasks` too, which is sorted; this keeps them in authored order.
    tooling: { ...landofile.tooling, ...toolingResolution.tasks },
    ...(landofile.events === undefined ? {} : { events: landofile.events }),
  },
  originAt: ([section, name, ...rest]) =>
    section === "tooling" && typeof name === "string"
      ? toolingIssueSource(toolingResolution.provenance, name, rest)
      : undefined,
});

/** `unresolved` holds the paths whose content is unknown, and why, when the project cannot be resolved. */
interface ResolvedHostCode {
  readonly document: HostCodeDocument;
  readonly unresolved?: { readonly paths: readonly ValidationIssuePath[]; readonly reason: string };
}

/** Resolve a loaded project's host code exactly as planning does, without contacting a provider. */
export const resolveHostCode = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
): Effect.fn.Return<ResolvedHostCode> {
  const loaded = (reason: string): ResolvedHostCode => ({
    document: { value: landofile.document },
    unresolved: { paths: landofile.pendingSites.map(({ path }) => path), reason },
  });
  const registry = yield* Effect.serviceOption(PluginRegistry);
  if (Option.isNone(registry)) return loaded("The plugin registry is not available.");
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
    if (resolved._tag === "ExpressionAborted") return loaded(resolved.error.message);
    const { blocked } = resolved.resolution;
    const document = plannedHostCode(resolved.resolution);
    return resolved._tag === "Resolved" || blocked === undefined
      ? { document }
      : { document, unresolved: { paths: blocked, reason: resolved.issues[0]?.message ?? "" } };
  }).pipe(
    Effect.provideService(PluginRegistry, registry.value),
    mapFailures((error) => loaded(error.message)),
    Effect.catch((fallback) => Effect.succeed(fallback)),
  );
});
