import { serviceImagePlatform } from "@lando/container-runtime/image-ensure";
import type { StateStoreError } from "@lando/sdk/errors";
import type { ServicePlan } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type {
  ArtifactPullPolicy,
  EventService,
  ProviderArtifactRef,
  ProviderError,
  RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { Context, DateTime, Effect } from "effect";
import {
  acquireReferencedArtifact,
  decideArtifactPull,
  openPullChecks,
  pullCheckKey,
  readArtifactRefreshAfterMs,
  recordPullCheck,
} from "./artifact-refresh.ts";
import { publishCommandWarnings } from "./command-warnings.ts";

interface SourceArtifactOptions {
  readonly refresh: boolean;
  readonly stateStore: Context.Service.Shape<typeof StateStore>;
  readonly events: Context.Service.Shape<typeof EventService>;
  readonly redactor: Pick<Redactor, "redactString">;
}

type SourceRef = Extract<NonNullable<ServicePlan["artifact"]>, { readonly kind: "ref" }>;

const sourceKey = (service: ServicePlan, refresh: boolean) =>
  JSON.stringify([
    service.name,
    service.artifact,
    serviceImagePlatform(service),
    service.pullPolicy,
    readArtifactRefreshAfterMs(service.extensions),
    refresh,
  ]);

const PrefetchedSourceArtifacts = Context.Reference<
  | {
      readonly provider: RuntimeProviderShape;
      readonly artifacts: ReadonlyMap<string, ProviderArtifactRef>;
    }
  | undefined
>("@lando/engine/PrefetchedSourceArtifacts", { defaultValue: () => undefined });

export const withPrefetchedSourceArtifacts = Effect.fnUntraced(function* <A, E, R>(
  input: {
    readonly provider: RuntimeProviderShape;
    readonly services: readonly ServicePlan[];
    readonly options: SourceArtifactOptions;
  },
  body: Effect.Effect<A, E, R>,
) {
  const { provider, services, options } = input;
  if (!provider.capabilities.artifactPull) return yield* body;
  const artifacts = new Map<string, ProviderArtifactRef>();
  for (const service of services) {
    const acquired = yield* acquireSourceArtifact(provider, service, options);
    if (acquired !== undefined) artifacts.set(sourceKey(service, options.refresh), acquired);
  }
  return yield* body.pipe(Effect.provideService(PrefetchedSourceArtifacts, { provider, artifacts }));
});

/**
 * Pull policy for one acquisition. An explicit service policy is authoritative on start and rebuild;
 * without one, start pulls only a missing image and rebuild refreshes with a local fallback.
 */
const acquisitionPolicy = (
  service: ServicePlan,
  refresh: boolean,
): { readonly policy: ArtifactPullPolicy; readonly localFallback: boolean } => {
  switch (service.pullPolicy) {
    case "always":
      return { policy: "always", localFallback: false };
    case "never":
      return { policy: "never", localFallback: false };
    case "build":
    case undefined:
      return refresh
        ? { policy: "always", localFallback: true }
        : { policy: "missing", localFallback: false };
    default:
      return service.pullPolicy satisfies never;
  }
};

const warnRefreshFallback = Effect.fnUntraced(function* (
  service: ServicePlan,
  artifact: SourceRef,
  error: ProviderError,
  options: SourceArtifactOptions,
) {
  const message = options.redactor.redactString(
    `Couldn't refresh ${artifact.ref}, so ${service.name} uses the local copy. ${error.message}`,
  );
  yield* publishCommandWarnings(
    [
      {
        code: "LANDO_ARTIFACT_REFRESH_FAILED",
        message,
        remediation: "Rebuild again once the registry is reachable to pick up updated images.",
        context: {
          service: String(service.name),
          artifact: options.redactor.redactString(artifact.ref),
          cause: error._tag,
        },
      },
    ],
    { events: options.events },
  );
});

const declaredArtifact = (
  service: ServicePlan,
  { ref, digest }: SourceRef,
): ProviderArtifactRef | undefined =>
  digest === undefined ? undefined : { providerId: service.provider, ref, digest };

/** Acquires a service's source image ref according to its pull policy before any build runs. */
export const resolveSourceArtifact = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  options: SourceArtifactOptions,
): Effect.fn.Return<ProviderArtifactRef | undefined, ProviderError> {
  const prefetched = yield* PrefetchedSourceArtifacts;
  const acquired =
    prefetched?.provider === provider
      ? prefetched.artifacts.get(sourceKey(service, options.refresh))
      : undefined;
  return acquired ?? (yield* acquireSourceArtifact(provider, service, options));
});

/** What a projection may use of a provider: it looks images up and never acquires one. */
export type ImageLookupProvider = Pick<
  RuntimeProviderShape,
  "id" | "version" | "platform" | "runtimeIdentity" | "capabilities" | "findArtifact"
>;

/**
 * The source image an acquisition without `refresh` would give, read from the runtime only. `undefined`
 * when a registry could still answer with another image, or the runtime does not have one.
 */
export const localSourceArtifact = Effect.fnUntraced(function* (
  provider: ImageLookupProvider,
  service: ServicePlan,
  stateStore: Context.Service.Shape<typeof StateStore>,
): Effect.fn.Return<
  { readonly source: ProviderArtifactRef | undefined } | undefined,
  ProviderError | StateStoreError
> {
  const artifact = service.artifact;
  if (artifact?.kind !== "ref") return { source: undefined };
  if (!provider.capabilities.artifactPull) return { source: declaredArtifact(service, artifact) };
  if (service.pullPolicy === "always") return undefined;
  const refreshAfterMs =
    service.pullPolicy === undefined ? readArtifactRefreshAfterMs(service.extensions) : undefined;
  if (refreshAfterMs !== undefined) {
    const checks = yield* (yield* openPullChecks(stateStore)).get;
    const action = decideArtifactPull({
      forced: false,
      refreshAfterMs,
      localPresent: true,
      checkedAt: checks?.[sourcePullCheckKey(provider, artifact.ref)]?.checkedAt,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
    if (action !== "reuse-local") return undefined;
  }
  const source = yield* provider.findArtifact?.(artifact.ref) ?? Effect.succeed(undefined);
  return source === undefined ? undefined : { source };
});

const sourcePullCheckKey = (
  provider: Pick<RuntimeProviderShape, "id" | "platform" | "runtimeIdentity">,
  ref: string,
) =>
  pullCheckKey({
    runtimeId: provider.runtimeIdentity ?? `${provider.id}:${provider.platform}`,
    platform: provider.platform,
    ref,
  });

const acquireSourceArtifact = (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  options: SourceArtifactOptions,
): Effect.Effect<ProviderArtifactRef | undefined, ProviderError> => {
  const artifact = service.artifact;
  if (artifact?.kind !== "ref") return Effect.succeed(undefined);
  if (!provider.capabilities.artifactPull) {
    return Effect.succeed(declaredArtifact(service, artifact));
  }
  const platform = serviceImagePlatform(service);
  const pull = (policy: ArtifactPullPolicy) =>
    provider.pullArtifact({ ref: artifact.ref, policy, ...(platform === undefined ? {} : { platform }) });
  if (service.pullPolicy !== undefined) {
    const { policy, localFallback } = acquisitionPolicy(service, options.refresh);
    if (!localFallback) return pull(policy);
    return pull(policy).pipe(
      Effect.catch((error) =>
        pull("never").pipe(
          Effect.catch(() => Effect.fail(error)),
          Effect.tap(() => warnRefreshFallback(service, artifact, error, options)),
        ),
      ),
    );
  }
  const refreshAfterMs = readArtifactRefreshAfterMs(service.extensions);
  return Effect.gen(function* () {
    const runtimeId = provider.runtimeIdentity ?? `${provider.id}:${provider.platform}`;
    const key = sourcePullCheckKey(provider, artifact.ref);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const checks = yield* openPullChecks(options.stateStore).pipe(
      Effect.flatMap((bucket) => bucket.get),
      Effect.catch(() => Effect.succeed(null)),
    );
    const onChecked =
      refreshAfterMs === undefined
        ? Effect.void
        : Effect.gen(function* () {
            const checkedAt = DateTime.toEpochMillis(yield* DateTime.now);
            const bucket = yield* openPullChecks(options.stateStore);
            yield* recordPullCheck(bucket, key, {
              ref: artifact.ref,
              platform: provider.platform,
              runtimeId,
              checkedAt,
              afterMs: refreshAfterMs,
            });
          });
    return yield* acquireReferencedArtifact({
      pull,
      forced: options.refresh,
      refreshAfterMs,
      checkedAt: checks?.[key]?.checkedAt,
      now,
      onChecked,
      onFallback: (error) => warnRefreshFallback(service, artifact, error, options),
    });
  });
};
