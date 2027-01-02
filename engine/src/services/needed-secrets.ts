import { mapFailureCause } from "@lando/sdk/command-result";
import {
  type EnvironmentValueResolutionError,
  type SecretFailure,
  type SecretStoreError,
  SecretsUnavailableError,
} from "@lando/sdk/errors";
import type { AppPlanBase, PreviewedSecret, SecretFileSource, ServicePlan } from "@lando/sdk/schema";
import { parseSecretReference } from "@lando/sdk/secrets";
import { ConfigService, type EnvironmentValueResolverSession, SecretStore } from "@lando/sdk/services";
import { Cause, Effect, Option, Result } from "effect";
import { type AdmissionError, hasAdmissionFailure } from "../execution/admission.ts";
import { admissionAwareResult } from "../lifecycle/failure-compensation.ts";

/** What one service needs from its secret sources. */
export interface SecretNeed {
  readonly service: ServicePlan;
  readonly environment?: boolean;
  readonly files?: boolean;
  readonly build?: boolean;
}

type NeededSecretsError =
  | AdmissionError
  | SecretStoreError
  | EnvironmentValueResolutionError
  | SecretsUnavailableError;

const isSecretFailure = (error: { readonly _tag: string }): error is SecretStoreError =>
  error._tag === "SecretNotFoundError" ||
  error._tag === "SecretStoreUnavailableError" ||
  error._tag === "SecretReferenceInvalidError";

const isUndelivered = (error: { readonly _tag: string }): boolean =>
  isSecretFailure(error) || error._tag === "EnvironmentValueResolutionError";

/** Public URLs resolve only once the router is ready, so they are left out. */
const resolvableEnvironment = ({ environment }: ServicePlan) =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([, value]) => typeof value === "string" || value._tag !== "RouteText",
    ),
  );

export const hasSecretEnvironment = (service: ServicePlan): boolean =>
  Object.values(resolvableEnvironment(service)).some((value) => typeof value !== "string");

/** One lookup: a store reference, or a host file or variable that only its own service entry can read. */
interface Lookup {
  readonly key: string;
  readonly name: string;
  readonly source: PreviewedSecret["source"];
  readonly scheme?: string | undefined;
  readonly services: Set<string>;
  readonly read: Effect.Effect<unknown, AdmissionError | SecretStoreError | EnvironmentValueResolutionError>;
}

const lookupsOf = (
  session: EnvironmentValueResolverSession,
  plan: AppPlanBase,
  needs: ReadonlyArray<SecretNeed>,
): ReadonlyArray<Lookup> => {
  const lookups = new Map<string, Lookup>();
  const add = (service: ServicePlan, lookup: Omit<Lookup, "services">) => {
    const known = lookups.get(lookup.key) ?? { ...lookup, services: new Set<string>() };
    known.services.add(service.name);
    lookups.set(lookup.key, known);
  };
  const addReference = (service: ServicePlan, reference: string) => {
    const parsed = parseSecretReference(reference);
    add(service, {
      key: `reference:${reference}`,
      name: reference,
      source: "store",
      scheme: Result.isSuccess(parsed) ? parsed.success.scheme : undefined,
      read: session.resolveEnvironment({ SECRET: { _tag: "SecretRef", reference } }),
    });
  };
  const addSource = (
    service: ServicePlan,
    source: SecretFileSource,
    read: Effect.Effect<unknown, AdmissionError | SecretStoreError | EnvironmentValueResolutionError>,
  ) => {
    if (source.kind === "file")
      add(service, { key: JSON.stringify(source), name: source.path, source: "host-file", read });
    else if (source.kind === "environment")
      add(service, { key: JSON.stringify(source), name: source.variable, source: "host-variable", read });
    else if (source.value._tag === "SecretRef") addReference(service, source.value.reference);
    else
      for (const part of source.value.parts)
        if (typeof part !== "string") addReference(service, part.reference);
  };
  for (const { service, environment, files, build } of needs) {
    if (environment === true)
      for (const value of Object.values(resolvableEnvironment(service)))
        if (typeof value !== "string" && value._tag !== "RouteText")
          addSource(service, { kind: "value", value }, Effect.void);
    if (files === true)
      for (const file of service.secretFiles ?? [])
        addSource(
          service,
          file.source,
          session.resolveSecretFiles(plan, { name: service.name, secretFiles: [file] }),
        );
    if (build === true)
      for (const secret of service.buildSecrets ?? [])
        addSource(
          service,
          secret.source,
          session.resolveBuildSecrets(plan, { name: service.name, buildSecrets: [secret] }),
        );
  }
  return [...lookups.values()];
};

const failureEntry = (error: SecretStoreError, services: ReadonlySet<string>): SecretFailure => {
  const [first = "", ...rest] = services;
  const { _tag, message, remediation } = error;
  const entry = { _tag, message, remediation, services: [first, ...rest] as const };
  switch (error._tag) {
    case "SecretNotFoundError":
      return { ...entry, id: error.secret };
    case "SecretStoreUnavailableError":
      return { ...entry, storeId: error.storeId, reason: error.reason };
    case "SecretReferenceInvalidError":
      return { ...entry, reference: error.reference };
    default:
      return error satisfies never;
  }
};

/**
 * Every secret the needs name that is not available: `undefined` when all are, the lookup's own error
 * for a single one, otherwise one error that lists them. A store that is unavailable is asked once.
 */
export const unavailableSecrets = Effect.fnUntraced(function* (
  session: EnvironmentValueResolverSession,
  plan: AppPlanBase,
  needs: ReadonlyArray<SecretNeed>,
) {
  const failed: { readonly error: SecretStoreError; readonly services: Set<string> }[] = [];
  const closed = new Map<string | undefined, Set<string>>();
  for (const { read, scheme, source, services } of lookupsOf(session, plan, needs)) {
    const waiting = source === "store" ? closed.get(scheme) : undefined;
    if (waiting !== undefined) {
      for (const name of services) waiting.add(name);
      continue;
    }
    const outcome = yield* admissionAwareResult(read);
    if (Result.isSuccess(outcome) || !isSecretFailure(outcome.failure)) continue;
    const error = outcome.failure;
    // One store can own several schemes.
    const same =
      error._tag === "SecretStoreUnavailableError"
        ? failed.find((entry) => "storeId" in entry.error && entry.error.storeId === error.storeId)
        : undefined;
    const entry = same ?? { error, services };
    for (const name of services) entry.services.add(name);
    if (same === undefined) failed.push(entry);
    if (error._tag === "SecretStoreUnavailableError") closed.set(scheme, entry.services);
  }
  const [first, ...rest] = failed;
  if (first === undefined || rest.length === 0) return first?.error;
  return new SecretsUnavailableError({
    message: "Some secrets that this app needs are not available.",
    failures: [
      failureEntry(first.error, first.services),
      ...rest.map(({ error, services }) => failureEntry(error, services)),
    ],
    remediation: "Provide each listed secret, then run the command again.",
  });
});

/**
 * Replaces a failure to deliver one secret with everything that is not available. A value that is
 * available but cannot be delivered keeps its own error only when nothing is missing.
 */
export const reportAllUnavailable =
  <R>(
    unavailable: Effect.Effect<SecretStoreError | SecretsUnavailableError | undefined, AdmissionError, R>,
  ) =>
  <A, E extends { readonly _tag: string }, R2>(
    effect: Effect.Effect<A, E, R2>,
  ): Effect.Effect<A, E | AdmissionError | SecretStoreError | SecretsUnavailableError, R | R2> =>
    effect.pipe(
      Effect.catchCause((cause) =>
        !hasAdmissionFailure(cause) &&
        cause.reasons.some((reason) => Cause.isFailReason(reason) && isUndelivered(reason.error))
          ? Effect.flatMap(unavailable, (all) =>
              Effect.failCause(
                mapFailureCause(cause, (error) => (isUndelivered(error) ? (all ?? error) : error)),
              ),
            )
          : Effect.failCause(cause),
      ),
    );

/** Resolves what the needs name, so that a later delivery through `session` asks no store again. */
export const resolveNeededSecrets = (
  session: EnvironmentValueResolverSession,
  plan: AppPlanBase,
  needs: ReadonlyArray<SecretNeed>,
): Effect.Effect<void, NeededSecretsError> =>
  Effect.forEach(
    needs,
    Effect.fnUntraced(function* ({ service, environment, files, build }) {
      if (files === true) yield* session.resolveSecretFiles(plan, service);
      if (build === true) yield* session.resolveBuildSecrets(plan, service);
      if (environment === true) yield* session.resolveEnvironment(resolvableEnvironment(service));
    }),
    { discard: true },
  ).pipe(reportAllUnavailable(unavailableSecrets(session, plan, needs)));

/** Which store references a preview may read: only bare ids that the host's environment serves. */
export const environmentStoreReferences = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))?.id;
  const config = yield* Effect.serviceOption(ConfigService);
  const defaultStore =
    store === "routed"
      ? ((Option.isSome(config) ? yield* config.value.get("defaultSecretStore") : undefined) ?? "env")
      : store;
  return {
    defaultStore,
    readable: (reference: string) =>
      defaultStore === "env" &&
      Result.match(parseSecretReference(reference), {
        onFailure: () => true,
        onSuccess: ({ scheme }) => scheme === undefined,
      }),
  };
});

/** Whether every source of these files can be read without contacting a secret store. */
export const readsOnlyHost = (
  sources: ReadonlyArray<SecretFileSource>,
  readable: (reference: string) => boolean,
): boolean =>
  sources.every((source) => {
    if (source.kind !== "value") return true;
    if (source.value._tag === "SecretRef") return readable(source.value.reference);
    return source.value.parts.every((part) => typeof part === "string" || readable(part.reference));
  });

/** Every secret the needs name and whether it is there. A store other than the environment is not asked. */
export const describeSecrets = Effect.fnUntraced(function* (
  session: EnvironmentValueResolverSession,
  plan: AppPlanBase,
  needs: { readonly certain: ReadonlyArray<SecretNeed>; readonly possible: ReadonlyArray<SecretNeed> },
  { defaultStore, readable }: Effect.Success<typeof environmentStoreReferences>,
) {
  const certain = new Set(lookupsOf(session, plan, needs.certain).map(({ key }) => key));
  return yield* Effect.forEach(
    lookupsOf(session, plan, [...needs.certain, ...needs.possible]),
    Effect.fnUntraced(function* ({ key, name, source, scheme, services, read }) {
      const storeId = source === "store" ? (scheme ?? defaultStore) : undefined;
      const secret = {
        name,
        source,
        ...(storeId === undefined ? {} : { store: storeId }),
        services: [...services],
        needed: certain.has(key) ? ("yes" as const) : ("maybe" as const),
      };
      if (source === "store" && !readable(name)) return { ...secret, status: "unchecked" as const };
      const result = yield* admissionAwareResult(read);
      return Result.match(result, {
        onSuccess: (): PreviewedSecret => ({ ...secret, status: "available" }),
        onFailure: ({ message, remediation }): PreviewedSecret => ({
          ...secret,
          status: "missing",
          message,
          remediation,
        }),
      });
    }),
  );
});
