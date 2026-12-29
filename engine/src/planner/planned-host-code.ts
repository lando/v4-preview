import { type InvocationProgram, compileShownSites } from "@lando/landofile/compiled-sites";
import { provenanceOf } from "@lando/landofile/provenance";
import { normalizeHostPlatform } from "@lando/paths";
import type { LoadScopedLandofile, ValidationIssuePath, ValidationIssueSource } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { resolveAppIdentity } from "./app-identity.ts";
import { declaredCapabilitiesFrom } from "./capability-source.ts";
import { readAppDataIdentity } from "./data-identity.ts";
import { withEnvFilesReadOnce } from "./env-file-reader.ts";
import { eventHostChoiceIssues } from "./event-host-choices.ts";
import {
  type ResolvedLandofile,
  environmentSitesOf,
  invocationSitesOf,
  plannerServices,
  resolveLandofileForLint,
} from "./event-set.ts";
import { effectiveInvocationSites } from "./invocation-authority.ts";
import { type ServiceCredsScope, loadedScopeContext } from "./landofile-scopes.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import type { EffectiveTooling } from "./tooling-composition.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/** Tooling and events to approve, and where a declaration was authored when the origins do not say. */
export interface HostCodeDocument {
  readonly value: Readonly<Record<string, unknown>>;
  /** Compiled expression sites that wait for a run. A document that could not be planned has none. */
  readonly sites: InvocationProgram;
  /** From `compileShownSites`, so without a value from the user's environment: text only, never covered. */
  readonly environmentSites: InvocationProgram;
  readonly originAt?: (path: ValidationIssuePath) => ValidationIssueSource | undefined;
}

/** The tooling and events of a project that could not be planned, as they were loaded. */
export const loadedHostCode = (landofile: LoadScopedLandofile): HostCodeDocument => ({
  value: landofile.document,
  sites: [],
  environmentSites: effectiveInvocationSites({
    landofile: landofile.document,
    taskNames: Object.keys(landofile.document.tooling ?? {}),
    sites: compileShownSites(provenanceOf(landofile), loadedScopeContext(landofile), landofile.pendingSites),
  }),
});

/**
 * A project's tooling and events as its plan holds them: planner-owned expressions evaluated, defaults
 * applied, and the tasks that service types add included. A run digests the plan's own copy, so an
 * approval or a finding must come from this document and not from the loaded one.
 */
export const plannedHostCode = (
  resolution: ResolvedLandofile,
  sites: InvocationProgram,
): HostCodeDocument => ({
  sites,
  environmentSites: environmentSitesOf(resolution),
  value: {
    // Every declared task is in `tasks` too, which is sorted; this keeps them in authored order.
    tooling: { ...resolution.landofile.tooling, ...resolution.toolingResolution.tasks },
    ...(resolution.landofile.events === undefined ? {} : { events: resolution.landofile.events }),
  },
  originAt: ([section, name, ...rest]) =>
    section === "tooling" && typeof name === "string"
      ? toolingIssueSource(resolution.toolingResolution.provenance, name, rest)
      : undefined,
});

/**
 * `unresolved` is set when the project's own content keeps part of it from resolving: the paths whose
 * content is unknown, and why. The tasks that the affected service types add are missing then.
 */
interface ResolvedHostCode {
  readonly document: HostCodeDocument;
  /** Event steps that Lando refuses to run, so nobody can approve them. */
  readonly refused: readonly PlannerIssue[];
  /** The whole project as planning reads it, unless its content stops that. */
  readonly planned?: {
    readonly landofile: LoadScopedLandofile;
    readonly services: ServiceCredsScope;
    readonly tasks: EffectiveTooling;
    /** The paths whose expressions are still there. */
    readonly unfilled: readonly ValidationIssuePath[];
  };
  readonly unresolved?: { readonly paths: readonly ValidationIssuePath[]; readonly reason: string };
}

const sentences = (messages: readonly string[]) => [...new Set(messages)].join(" ");

/**
 * Resolve a loaded project's host code exactly as planning does, without contacting a provider. Fails
 * when something other than the project's content is wrong, since then nothing it holds can be trusted.
 */
export const resolveHostCode = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const services = yield* plannerServices;
  const { appRoot } = landofile.context;
  const recorded = yield* readAppDataIdentity(yield* resolveAppIdentity(appRoot));
  const declared = declaredCapabilitiesFrom(
    services.pluginRegistry,
    services.pathsService?.platform ?? normalizeHostPlatform(),
  );
  const loaded = (messages: readonly string[]): ResolvedHostCode => ({
    document: loadedHostCode(landofile),
    refused: [],
    unresolved: { paths: landofile.pendingSites.map(({ path }) => path), reason: sentences(messages) },
  });
  const resolved = yield* resolveLandofileForLint({
    ...services,
    landofile,
    ...(recorded?.name === undefined ? {} : { dataName: recorded.name }),
    placement: (provider) => {
      const capabilities = declared(provider);
      return Effect.succeed(capabilities === undefined ? undefined : { provider, capabilities });
    },
  }).pipe(
    withEnvFilesReadOnce,
    Effect.map(Result.succeed),
    // An error that names no place in the project, such as a broken plugin, is not about its content.
    Effect.catch((error) =>
      error._tag === "LandofileValidationError" && error.issues.length === 0
        ? Effect.fail(error)
        : Effect.succeed(Result.fail(error)),
    ),
  );
  if (Result.isFailure(resolved)) return loaded([resolved.failure.message]);
  const outcome = resolved.success;
  if (outcome._tag === "ExpressionAborted") return loaded([outcome.error.message]);
  const { resolution } = outcome;
  const sites = yield* Effect.result(invocationSitesOf(resolution));
  if (Result.isFailure(sites)) return loaded([sites.failure.message]);
  const document = plannedHostCode(resolution, sites.success);
  const refused = eventHostChoiceIssues(resolution, sites.success);
  const planned = {
    landofile: { ...landofile, document: resolution.landofile, provenance: resolution.provenance },
    services: resolution.serviceCredsScope,
    tasks: resolution.toolingResolution.tasks,
    unfilled: resolution.compiled.pendingSites.map(({ path }) => path),
  };
  if (outcome._tag === "Resolved") return { document, refused, planned } satisfies ResolvedHostCode;
  const known = new Set(resolution.services.map(({ name }) => name));
  const complete = Object.entries(resolution.landofile.services ?? {}).every(([name, service]) =>
    known.has(service.from ?? name),
  );
  if (complete && resolution.blocked === undefined)
    return { document, refused, planned } satisfies ResolvedHostCode;
  const causes = [...resolution.unavailable.values()].flat();
  return {
    document,
    refused,
    planned,
    unresolved: {
      paths: resolution.blocked ?? [],
      reason: sentences((causes.length > 0 ? causes : outcome.issues).map(({ message }) => message)),
    },
  } satisfies ResolvedHostCode;
});
