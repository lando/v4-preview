import { ProviderConfigError, type ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { type ServicePlan, isValidImageReference } from "@lando/sdk/schema";
import type { ArtifactLookupSpec, ArtifactPullPolicy, ArtifactPullSpec } from "@lando/sdk/services";
import { Effect } from "effect";

import type { PullDialect } from "./dialect.ts";
import { parseImagePlatform } from "./dialect.ts";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "./engine-api.ts";
import { missingApi, parseEngineJson } from "./engine-errors.ts";
import { parseJsonOrUndefined } from "./engine-json.ts";
import {
  INVALID_REFERENCE_REMEDIATION,
  type PullImageOptions,
  classifyPullFailure,
  inspectImageId,
  inspectRepoDigests,
  inspectRequest,
  invalidImageReferenceError,
  localImageMatchesPlatform,
  neverPullRemediation,
  pullImage,
  textField,
} from "./image-pull.ts";
import { redactDetails, redactResponseDetails, redactorFor, withApiReason } from "./redact.ts";

export interface EnsureImageOptions<E = never> {
  readonly ctx: ProviderErrorContext;
  readonly dialect: PullDialect;
  readonly force?: boolean;
  readonly platform?: string;
  /** The service's acquisition intent; `never` forbids every pull, including a forced one. */
  readonly pullPolicy?: ServicePlan["pullPolicy"];
  /** Service whose build produced this image; set, ensure never contacts a registry, forced or not. */
  readonly producedFor?: string;
  readonly publish?: PullImageOptions<E>["publish"];
}

const request = (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  input: EngineHttpRequest,
): Effect.Effect<EngineHttpResponse, ProviderUnavailableError | ProviderInternalError> =>
  api.request === undefined
    ? Effect.fail(
        missingApi(ctx, "apply", `provider-${ctx.providerId} apply requires a container engine API client.`),
      )
    : api.request(input);

const localPlatformLabel = (inspect: unknown): string => {
  const os = textField(inspect, "Os") ?? "unknown";
  const architecture = textField(inspect, "Architecture") ?? "unknown";
  const variant = textField(inspect, "Variant");
  return variant === undefined ? `${os}/${architecture}` : `${os}/${architecture}/${variant}`;
};

export const serviceImagePlatform = (service: ServicePlan): string | undefined => {
  const compose = service.extensions.compose;
  if (typeof compose !== "object" || compose === null || Array.isArray(compose)) return undefined;
  const platform = Reflect.get(compose, "platform");
  return typeof platform === "string" && platform.length > 0 ? platform : undefined;
};

/** Which image a service runs from `ref`, reading back the version its data contract asks for. */
export const imageLookup = (service: ServicePlan, ref: string): ArtifactLookupSpec => {
  const platform = serviceImagePlatform(service);
  const versionEnv = service.dataVersion?.series?.imageVersion?.env;
  return {
    ref,
    ...(platform === undefined ? {} : { platform }),
    ...(versionEnv === undefined ? {} : { readEnv: [versionEnv] }),
  };
};

export const sourceImagePull = (
  service: ServicePlan,
  ref: string,
  policy: ArtifactPullPolicy,
): ArtifactPullSpec => ({ ...imageLookup(service, ref), policy });

/** True when the service's planned image is one a provider build produced, not a registry reference. */
export const isProducedArtifact = (service: ServicePlan): boolean =>
  service.artifact?.kind === "ref" && service.artifact.origin === "build";

const pull = <E = never>(api: EngineHttpApi, reference: string, options: EnsureImageOptions<E>) =>
  pullImage(api, reference, {
    ctx: options.ctx,
    dialect: options.dialect,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.publish === undefined ? {} : { publish: options.publish }),
  }).pipe(Effect.map(({ imageId }) => imageId));

const localBuildPlatformError = (
  ctx: ProviderErrorContext,
  reference: string,
  platform: string,
  inspect: unknown,
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "apply",
    message: `Local image ${reference} is ${localPlatformLabel(inspect)} but the service pins ${platform}.`,
    details: redactDetails(
      {
        reference,
        local: localPlatformLabel(inspect),
        platform,
      },
      redactorFor(ctx),
    ),
    remediation:
      "Rebuild the image for the pinned platform, or delete the local tag so Lando can pull the matching registry image.",
  });

const neverPullError = (
  ctx: ProviderErrorContext,
  reference: string,
  problem: { readonly message: string; readonly remediation: string },
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "apply",
    message: problem.message,
    details: redactDetails({ reference, pullPolicy: "never" }, redactorFor(ctx)),
    remediation: problem.remediation,
  });

const producedImageError = (
  ctx: ProviderErrorContext,
  input: { readonly service: string; readonly reference: string; readonly problem: string },
): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "apply",
    message: `Image ${input.reference} that Lando built for ${input.service} ${input.problem} Lando never pulls an image it built.`,
    details: redactDetails({ service: input.service, reference: input.reference }, redactorFor(ctx)),
    remediation: `Run \`lando rebuild -s ${input.service}\` to build it again.`,
  });

/** A Lando-built image the engine cannot find; it exists in no registry, so only a rebuild restores it. */
export const producedImageMissing = (
  ctx: ProviderErrorContext,
  service: string,
  reference: string,
): ProviderUnavailableError =>
  producedImageError(ctx, { service, reference, problem: "is no longer present locally." });

const missingLocalImage = (ctx: ProviderErrorContext, reference: string): ProviderUnavailableError =>
  neverPullError(ctx, reference, {
    message: `Container image ${reference} is not present locally, and pull_policy: never forbids pulling it.`,
    remediation: neverPullRemediation(reference),
  });

const inspectFailure = (
  ctx: ProviderErrorContext,
  response: EngineHttpResponse,
): ProviderUnavailableError | ProviderConfigError => {
  const redactor = redactorFor(ctx);
  const message = withApiReason(`Image inspect failed with HTTP ${response.status}.`, response, redactor);
  const details = redactResponseDetails(response, redactor);
  if (classifyPullFailure(message, response.status) === "invalid-reference") {
    return new ProviderConfigError({
      providerId: ctx.providerId,
      operation: "apply",
      message,
      details,
      remediation: INVALID_REFERENCE_REMEDIATION,
    });
  }
  return new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "apply",
    message,
    details,
    remediation: ctx.remediation,
  });
};

const unparseablePlatformError = (ctx: ProviderErrorContext, platform: string): ProviderUnavailableError =>
  new ProviderUnavailableError({
    providerId: ctx.providerId,
    operation: "apply",
    message: `Service platform pin ${platform} is not a valid os/arch or os/arch/variant value.`,
    details: redactDetails({ platform }, redactorFor(ctx)),
    remediation: "Use a platform pin such as linux/amd64 or linux/arm/v7.",
  });

/** Makes the image available locally and returns the id the engine resolves the reference to. */
export const ensureImage = Effect.fn("RuntimeProvider.ensureImage")(function* <E = never>(
  api: EngineHttpApi,
  reference: string,
  options: EnsureImageOptions<E>,
): Effect.fn.Return<
  string | undefined,
  ProviderUnavailableError | ProviderConfigError | ProviderInternalError | E
> {
  if (!isValidImageReference(reference)) {
    return yield* Effect.fail(invalidImageReferenceError(options.ctx, "apply", reference));
  }
  const platform = options.platform;
  const pin = platform === undefined ? undefined : parseImagePlatform(platform);
  if (platform !== undefined && pin === undefined) {
    return yield* Effect.fail(unparseablePlatformError(options.ctx, platform));
  }
  const producedFor = options.producedFor;
  const pullAllowed = options.pullPolicy !== "never" && producedFor === undefined;
  // A forced retry that cannot pull re-checks the local image like any other ensure.
  if (options.force === true && pullAllowed) return yield* pull(api, reference, options);

  const inspectResponse = yield* request(api, options.ctx, inspectRequest(options.dialect, reference));
  if (inspectResponse.status === 404) {
    if (producedFor !== undefined) {
      return yield* Effect.fail(producedImageMissing(options.ctx, producedFor, reference));
    }
    if (!pullAllowed) return yield* Effect.fail(missingLocalImage(options.ctx, reference));
    return yield* pull(api, reference, options);
  }
  if (inspectResponse.status !== 200) {
    return yield* Effect.fail(inspectFailure(options.ctx, inspectResponse));
  }
  if (platform === undefined || pin === undefined)
    return inspectImageId(parseJsonOrUndefined(inspectResponse.body));
  const decoded = yield* parseEngineJson(inspectResponse, options.ctx, "apply", {
    message: "Container engine API returned malformed JSON.",
    details: redactResponseDetails(inspectResponse, redactorFor(options.ctx)),
  });
  const matches = yield* localImageMatchesPlatform((input) => request(api, options.ctx, input), {
    dialect: options.dialect,
    reference,
    inspect: decoded,
    pin,
  });
  if (matches) return inspectImageId(decoded);
  // A produced image never comes from a registry, whatever RepoDigests its base left behind.
  if (producedFor !== undefined) {
    return yield* Effect.fail(
      producedImageError(options.ctx, {
        service: producedFor,
        reference,
        problem: `is ${localPlatformLabel(decoded)} but the service pins ${platform}.`,
      }),
    );
  }
  if (inspectRepoDigests(decoded).length > 0) {
    if (!pullAllowed)
      return yield* Effect.fail(
        neverPullError(options.ctx, reference, {
          message: `Local image ${reference} is ${localPlatformLabel(decoded)} but the service pins ${platform}, and pull_policy: never forbids pulling it.`,
          remediation: `Load ${reference} for ${platform} into the container engine, or remove pull_policy: never so Lando can pull the matching image.`,
        }),
      );
    return yield* pull(api, reference, options);
  }
  return yield* Effect.fail(localBuildPlatformError(options.ctx, reference, platform, decoded));
});

export const makeEnsureImage =
  <E = never>(
    api: EngineHttpApi,
    options: Omit<EnsureImageOptions<E>, "force" | "platform" | "pullPolicy">,
  ): ((input: {
    readonly service: ServicePlan;
    readonly ref: string;
    readonly force: boolean;
  }) => Effect.Effect<
    string | undefined,
    ProviderUnavailableError | ProviderConfigError | ProviderInternalError | E
  >) =>
  ({ service, ref, force }) => {
    const platform = serviceImagePlatform(service);
    return ensureImage(api, ref, {
      ...options,
      force,
      ...(platform === undefined ? {} : { platform }),
      ...(service.pullPolicy === undefined ? {} : { pullPolicy: service.pullPolicy }),
      ...(isProducedArtifact(service) ? { producedFor: String(service.name) } : {}),
    });
  };
