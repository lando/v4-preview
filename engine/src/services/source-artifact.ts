import { imageLookup, serviceImagePlatform, sourceImagePull } from "@lando/container-runtime/image-ensure";
import { sameImageId } from "@lando/container-runtime/image-pull";
import type { StateStoreError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type ServiceDataVersion,
  type ServiceName,
  type ServicePlan,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type {
  ArtifactPullPolicy,
  EventService,
  ProviderArtifactRef,
  ProviderError,
  PulledArtifact,
  RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { type Context, DateTime, Effect, Result } from "effect";
import {
  acquireReferencedArtifact,
  decideArtifactPull,
  openPullChecks,
  pullCheckKey,
  readArtifactRefreshAfterMs,
  recordPullCheck,
} from "./artifact-refresh.ts";
import { publishCommandWarnings } from "./command-warnings.ts";
import { OperationImagesRef } from "./operation-images.ts";

interface SourceArtifactOptions {
  readonly refresh: boolean;
  readonly stateStore: Context.Service.Shape<typeof StateStore>;
  readonly events: Context.Service.Shape<typeof EventService>;
  readonly redactor: Pick<Redactor, "redactString">;
}

type SourceRef = Extract<NonNullable<ServicePlan["artifact"]>, { readonly kind: "ref" }>;

const runtimeIdOf = (provider: Pick<RuntimeProviderShape, "id" | "platform" | "runtimeIdentity">) =>
  provider.runtimeIdentity ?? `${provider.id}:${provider.platform}`;

/** What decides which image an acquisition gives. A policy that ignores `refresh` gives the same one either way. */
const sourceKey = (provider: RuntimeProviderShape, service: ServicePlan, refresh: boolean) =>
  JSON.stringify([
    runtimeIdOf(provider),
    service.name,
    service.artifact,
    serviceImagePlatform(service),
    service.pullPolicy,
    readArtifactRefreshAfterMs(service.extensions),
    acquisitionPolicy(service, refresh),
  ]);

export const artifactRef = ({ providerId, ref, digest }: PulledArtifact): ProviderArtifactRef => ({
  providerId,
  ref,
  ...(digest === undefined ? {} : { digest }),
});

export interface AcquiredDatabaseImages {
  /** Each service's version contract, stamped with the image acquired for it. */
  readonly contracts: ReadonlyMap<ServiceName, ServiceDataVersion>;
  /** Services whose image could not be acquired. The build phase tries again and reports the failure. */
  readonly failed: readonly ServicePlan[];
}

/** Says what a long pull is for: it runs before the build phase that shows progress. */
const announceSlowAcquisition =
  (service: ServicePlan, ref: string, options: SourceArtifactOptions) =>
  <A, E>(acquire: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.scoped(
      DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          options.events.publish(
            MessageInfoEvent.make({
              body: options.redactor.redactString(`Getting ${ref} for ${service.name}…`),
              timestamp,
            }),
          ),
        ),
        Effect.delay("2 seconds"),
        Effect.forkScoped,
        Effect.andThen(acquire),
      ),
    );

/**
 * Acquires the image of every service that states how to read its server version, so the version comes
 * from the image the service will run rather than from its tag.
 */
export const acquireDatabaseImages = Effect.fnUntraced(function* (input: {
  readonly provider: RuntimeProviderShape;
  readonly services: readonly ServicePlan[];
  readonly options: SourceArtifactOptions;
}): Effect.fn.Return<AcquiredDatabaseImages> {
  const { provider, services, options } = input;
  const contracts = new Map<ServiceName, ServiceDataVersion>();
  const failed: ServicePlan[] = [];
  for (const service of provider.capabilities.artifactPull ? services : []) {
    const contract = service.dataVersion;
    if (service.artifact?.kind !== "ref" || contract?.series?.imageVersion === undefined) continue;
    const pulled = yield* Effect.result(
      acquireSourceArtifact(provider, service, options).pipe(
        announceSlowAcquisition(service, service.artifact.ref, options),
      ),
    );
    if (Result.isFailure(pulled)) {
      failed.push(service);
      continue;
    }
    if (pulled.success === undefined) continue;
    contracts.set(service.name, stampDataVersionImage(contract, pulled.success));
  }
  return { contracts, failed };
});

/** Tries again to acquire images that failed before, and stamps their contracts. A second failure is final. */
export const retryDatabaseImages = Effect.fnUntraced(function* (input: {
  readonly provider: RuntimeProviderShape;
  readonly services: readonly ServicePlan[];
  readonly options: SourceArtifactOptions;
}): Effect.fn.Return<ReadonlyMap<ServiceName, ServiceDataVersion>, ProviderError> {
  const contracts = new Map<ServiceName, ServiceDataVersion>();
  for (const service of input.services) {
    const pulled = yield* acquireSourceArtifact(input.provider, service, input.options);
    if (pulled !== undefined && service.dataVersion !== undefined)
      contracts.set(service.name, stampDataVersionImage(service.dataVersion, pulled));
  }
  return contracts;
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

/** What a projection may use of a provider: it looks images up and never acquires one. */
export type ImageLookupProvider = Pick<
  RuntimeProviderShape,
  "id" | "version" | "platform" | "runtimeIdentity" | "capabilities" | "findArtifact"
>;

/** The image the runtime now has under a service's reference, if any. Never contacts a registry. */
export const findSourceImage = (
  provider: ImageLookupProvider,
  service: ServicePlan,
  { ref }: Pick<SourceRef, "ref">,
) => {
  const lookup = imageLookup(service, ref);
  const { platform: _platform, ...anyPlatform } = lookup;
  return provider.findArtifact(service.pullPolicy === "never" ? anyPlatform : lookup);
};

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
  const found = yield* findSourceImage(provider, service, artifact);
  return found === undefined ? undefined : { source: artifactRef(found) };
});

const sourcePullCheckKey = (
  provider: Pick<RuntimeProviderShape, "id" | "platform" | "runtimeIdentity">,
  ref: string,
) =>
  pullCheckKey({
    runtimeId: runtimeIdOf(provider),
    platform: provider.platform,
    ref,
  });

/** Whether a service names its image by content, so the name can never mean another one. */
export const isPinned = ({ artifact }: ServicePlan): boolean =>
  artifact?.kind === "ref" && artifact.ref.includes("@");

const sameImage = (left: PulledArtifact, right: PulledArtifact): boolean =>
  left.imageId !== undefined && right.imageId !== undefined
    ? sameImageId(left.imageId, right.imageId)
    : left.digest === right.digest;

/**
 * The source image this operation acquired for a service, or the one that an event step has put under
 * its name since. Only looks at the runtime, and only after such a step.
 */
export const knownSourceArtifact = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  refresh: boolean,
): Effect.fn.Return<PulledArtifact | undefined, ProviderError> {
  const operation = yield* OperationImagesRef;
  const key = sourceKey(provider, service, refresh);
  const known = operation?.sources.get(key);
  if (operation === undefined || known === undefined) return undefined;
  const { artifact } = service;
  const seenAt = operation.eventSteps.ran;
  if (
    known.seenAt === seenAt ||
    artifact?.kind !== "ref" ||
    isPinned(service) ||
    !provider.capabilities.artifactPull
  )
    return known.image;
  const found = yield* findSourceImage(provider, service, artifact);
  const image = found === undefined || sameImage(known.image, found) ? known.image : found;
  operation.sources.set(key, { image, seenAt });
  return image;
});

/** Acquires a service's source image according to its pull policy, once in an operation. */
export const acquireSourceArtifact = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  options: SourceArtifactOptions,
): Effect.fn.Return<PulledArtifact | undefined, ProviderError> {
  const known = yield* knownSourceArtifact(provider, service, options.refresh);
  if (known !== undefined) return known;
  const acquired = yield* pullSourceArtifact(provider, service, options);
  const operation = yield* OperationImagesRef;
  if (acquired !== undefined)
    operation?.sources.set(sourceKey(provider, service, options.refresh), {
      image: acquired,
      seenAt: operation.eventSteps.ran,
    });
  return acquired;
});

const pullSourceArtifact = (
  provider: RuntimeProviderShape,
  service: ServicePlan,
  options: SourceArtifactOptions,
): Effect.Effect<PulledArtifact | undefined, ProviderError> => {
  const artifact = service.artifact;
  if (artifact?.kind !== "ref") return Effect.succeed(undefined);
  if (!provider.capabilities.artifactPull) {
    return Effect.succeed(declaredArtifact(service, artifact));
  }
  const pull = (policy: ArtifactPullPolicy) =>
    provider.pullArtifact(sourceImagePull(service, artifact.ref, policy));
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
              runtimeId: runtimeIdOf(provider),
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
