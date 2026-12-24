import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { ArtifactListing, ArtifactSelector } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { type EngineHttpApi, type ProviderErrorContext, isSuccessStatus } from "./engine-api.ts";
import { missingApi, parseEngineJson } from "./engine-errors.ts";
import { encodeEngineFilters } from "./engine-json.ts";
import { BUILT_ARTIFACT_PREFIX, BUILT_ARTIFACT_STORE_LABEL } from "./image-build.ts";
import { buildBaseReference, isBuildBaseRef } from "./image-build-base.ts";
import { redactResponseDetails, redactorFor, withApiReason } from "./redact.ts";

export const normalizeImageRef = (ref: string): string =>
  ref.replace(/^(?:docker\.io\/library\/|localhost\/)/u, "").replace(/:latest$/u, "");

const Images = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    ParentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    RepoTags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    Dangling: Schema.optionalKey(Schema.Boolean),
  }),
);
export type ImageSummary = (typeof Images.Type)[number];

export const listImageSummaries = Effect.fn("RuntimeProvider.listArtifacts")(function* (
  api: EngineHttpApi,
  selector: ArtifactSelector | undefined,
  ctx: ProviderErrorContext,
  options: { readonly all?: true; readonly dangling?: true; readonly reference?: string } = {},
) {
  const request = api.request;
  if (request === undefined) return yield* Effect.fail(missingApi(ctx, "listArtifacts"));
  const redactor = redactorFor(ctx);
  const filters = encodeEngineFilters({
    label: Object.entries(selector?.labels ?? {}).map(([key, value]) => `${key}=${value}`),
    ...(options.dangling === true ? { dangling: ["true"] } : {}),
    ...(options.reference === undefined ? {} : { reference: [options.reference] }),
  });
  const response = yield* request({
    method: "GET",
    path: `/images/json?filters=${filters}${options.all ? "&all=true" : ""}`,
  }).pipe(
    mapFailures((cause) => {
      const fields = {
        providerId: ctx.providerId,
        operation: "listArtifacts",
        message: redactor.redactString(cause.message),
        remediation: ctx.remediation,
        cause,
      };
      return cause instanceof ProviderUnavailableError
        ? new ProviderUnavailableError(fields)
        : new ProviderInternalError(fields);
    }),
  );
  if (!isSuccessStatus(response.status))
    return yield* Effect.fail(
      new ProviderInternalError({
        providerId: ctx.providerId,
        operation: "listArtifacts",
        message: withApiReason(`Image listing failed with HTTP ${response.status}.`, response, redactor),
        details: redactResponseDetails(response, redactor),
        remediation: ctx.remediation,
      }),
    );
  const body = yield* parseEngineJson(response, ctx, "listArtifacts");
  const images = yield* Schema.decodeUnknownEffect(Images)(body).pipe(
    mapFailures(
      () =>
        new ProviderInternalError({
          providerId: ctx.providerId,
          operation: "listArtifacts",
          message: "Image listing returned an invalid image list.",
          remediation: ctx.remediation,
        }),
    ),
  );
  return images;
});

/**
 * Images still holding a temporary base name that a killed build of this store left, with only those
 * names. Such an image is usually a pulled one, so it has no store label and other names may be on it.
 */
export const listBuildBaseNames = (
  api: EngineHttpApi,
  store: string,
  ctx: ProviderErrorContext,
): ReturnType<typeof listImageSummaries> => {
  const prefix = `${BUILT_ARTIFACT_PREFIX}${store}-`;
  return listImageSummaries(api, undefined, ctx, { reference: buildBaseReference(prefix) }).pipe(
    Effect.map((images) =>
      images.flatMap((image) => {
        const names = (image.RepoTags ?? []).filter(
          (ref) => isBuildBaseRef(ref) && normalizeImageRef(ref).startsWith(prefix),
        );
        return names.length === 0 || image.Labels?.[BUILT_ARTIFACT_STORE_LABEL] === store
          ? []
          : [{ ...image, RepoTags: names }];
      }),
    ),
  );
};

export const listContainerArtifacts = (
  api: EngineHttpApi,
  selector: ArtifactSelector,
  ctx: ProviderErrorContext,
  options: { readonly all?: true; readonly buildBaseNames?: boolean } = {},
): Effect.Effect<readonly ArtifactListing[], ProviderUnavailableError | ProviderInternalError> =>
  Effect.gen(function* () {
    const labeled = yield* listImageSummaries(api, selector, ctx, options.all === true ? { all: true } : {});
    const store = selector.labels[BUILT_ARTIFACT_STORE_LABEL];
    if (options.buildBaseNames !== true || store === undefined) return labeled;
    return [...labeled, ...(yield* listBuildBaseNames(api, store, ctx))];
  }).pipe(
    Effect.map((images) =>
      images.map((image) => ({
        id: image.Id,
        refs: (image.RepoTags ?? []).filter((ref) => ref !== "<none>:<none>").map(normalizeImageRef),
      })),
    ),
  );
