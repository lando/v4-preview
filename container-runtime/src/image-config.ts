import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Predicate, Result, Schema } from "effect";

import { tryParseJson } from "./engine-json.ts";
import type { ContainerBuildHttpApi } from "./image-build-http.ts";
import { imageVolumePaths } from "./volume-lifetime.ts";

export type ImageConfigInspectionInput = {
  readonly baseRef: string;
  readonly providerId: string;
  readonly request: NonNullable<ContainerBuildHttpApi["request"]>;
  /** Operation named by a failure; defaults to the image-build path. */
  readonly operation?: "buildArtifact" | "bringUp.create";
  /** Subject named by a failure, for example "inherited image". */
  readonly subject?: string;
};

const ImageInspect = Schema.Struct({
  Os: Schema.optionalKey(Schema.String),
  Architecture: Schema.optionalKey(Schema.String),
  Variant: Schema.optionalKey(Schema.String),
  Config: Schema.Struct({
    User: Schema.optionalKey(Schema.String),
    Entrypoint: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    Volumes: Schema.optionalKey(Schema.Unknown),
  }),
});

export interface ImageConfig {
  readonly user: string | undefined;
  /** The image's own ENTRYPOINT; absent and null both mean none. */
  readonly entrypoint: ReadonlyArray<string> | undefined;
  /** Container paths the image declares with VOLUME; malformed metadata reads as none. */
  readonly volumes: ReadonlyArray<string>;
  /** Whether the image declares any VOLUME, including paths `volumes` leaves out. */
  readonly declaresVolume: boolean;
  /** The image's own `os/architecture[/variant]`, when the engine reports the first two. */
  readonly platform: string | undefined;
}

const remediation = (input: ImageConfigInspectionInput): string =>
  `Verify that ${input.baseRef} is available and returns valid image configuration through the container API.`;

const configError = (
  input: ImageConfigInspectionInput,
  message: string,
  cause?: unknown,
): ProviderInternalError =>
  new ProviderInternalError({
    providerId: input.providerId,
    operation: input.operation ?? "buildArtifact",
    message,
    remediation: remediation(input),
    ...(cause === undefined ? {} : { cause }),
  });

export const inspectImageConfig = (
  input: ImageConfigInspectionInput,
): Effect.Effect<ImageConfig, ProviderUnavailableError | ProviderInternalError> =>
  input
    .request({
      method: "GET",
      path: `/images/${encodeURIComponent(input.baseRef.replace(/^sha256:/u, ""))}/json`,
    })
    .pipe(
      mapFailures((cause) =>
        cause instanceof ProviderUnavailableError
          ? cause
          : configError(
              input,
              `Unable to inspect ${input.subject ?? "image"} configuration for ${input.baseRef}.`,
              cause,
            ),
      ),
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? Effect.succeed(response.body)
          : Effect.fail(
              new ProviderUnavailableError({
                providerId: input.providerId,
                operation: input.operation ?? "buildArtifact",
                message: `${input.subject ?? "Image"} configuration inspection failed with HTTP ${response.status}.`,
                details: { status: response.status },
                remediation: remediation(input),
              }),
            ),
      ),
      Effect.flatMap((body) =>
        tryParseJson(body, (cause) =>
          configError(
            input,
            `${input.subject ?? "Image"} configuration inspection returned malformed JSON.`,
            cause,
          ),
        ),
      ),
      Effect.flatMap((value) => {
        const decoded = Schema.decodeUnknownResult(ImageInspect)(value);
        if (Result.isFailure(decoded)) {
          return Effect.fail(
            configError(
              input,
              `${input.subject ?? "Image"} configuration inspection returned malformed configuration.`,
              decoded.failure,
            ),
          );
        }
        const { Os: os, Architecture: architecture, Variant: variant, Config: config } = decoded.success;
        return Effect.succeed({
          user: config.User,
          entrypoint: config.Entrypoint ?? undefined,
          volumes: imageVolumePaths(config.Volumes),
          declaresVolume: Predicate.isObject(config.Volumes) && Object.keys(config.Volumes).length > 0,
          platform:
            os && architecture ? [os, architecture, ...(variant ? [variant] : [])].join("/") : undefined,
        });
      }),
    );
