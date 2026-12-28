import { mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeSnapshotArtifact, VolumeSnapshotRef } from "@lando/sdk/schema";
import { DateTime, Effect, Schema } from "effect";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import { sameImageId } from "./image-pull.ts";
import {
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  VOLUME_OWNER_LABEL,
  VOLUME_SELECTOR_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "./labels.ts";

export const nativeSnapshotRepo = "localhost/lando-volume-snapshot";
export const nativeSnapshotTag = (id: string) => id.replace(/[^a-zA-Z0-9_.-]/gu, "-").toLowerCase();
const nativeSnapshotImage = (id: string) => `${nativeSnapshotRepo}:${nativeSnapshotTag(id)}`;
export const SnapshotImageId = Schema.String.check(Schema.isPattern(/^(?:sha256:)?[0-9a-f]{64}$/u)).pipe(
  Schema.brand("SnapshotImageId"),
);
export type SnapshotImageId = typeof SnapshotImageId.Type;
const ImageSize = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const Labels = Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String)));
// Podman compat can normalize a missing sha256:<hex> to docker.io/library/sha256:<hex>.
// A bare 64-hex ID cannot be a repository name.
export const requestImageId = (id: SnapshotImageId) => id.replace(/^sha256:/u, "");
export const catalogImageId = (id: SnapshotImageId) => `sha256:${requestImageId(id)}`;

const SnapshotImage = Schema.fromJsonString(
  Schema.Struct({
    Id: SnapshotImageId,
    Size: ImageSize,
    RepoTags: Schema.Array(Schema.String),
    Config: Schema.optionalKey(Schema.NullOr(Schema.Struct({ Labels }))),
  }),
);

type SnapshotOperation = "inspectVolumeSnapshot" | "removeVolumeSnapshot" | "restoreVolume";
type SnapshotWrite = "snapshotVolume" | "snapshotVolume.rollback";
export type SnapshotEngine = Pick<ProviderDataPlaneOptions, "api" | "providerId"> & {
  readonly store?: string;
};

export const verificationFailure = (
  { providerId, store }: SnapshotEngine,
  operation: SnapshotOperation | SnapshotWrite | "listVolumeSnapshots",
  reason?: string | number,
) =>
  new VolumeOperationError({
    providerId,
    operation,
    ...(store === undefined ? {} : { store }),
    message:
      typeof reason === "number"
        ? `The container engine refused the native snapshot operation (HTTP ${reason}).`
        : (reason ?? "The native snapshot or its recording engine could not be verified."),
    remediation:
      operation === "listVolumeSnapshots" || operation === "snapshotVolume"
        ? "Check provider runtime health with lando doctor and retry."
        : "Reconnect the original engine and check the saved snapshot image before retrying.",
    ...(typeof reason === "number" ? { details: { status: reason, body: "[redacted]" } } : {}),
  });

export const readSnapshotImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  id: string,
  operation: SnapshotOperation | SnapshotWrite,
) {
  const { api, providerId } = engine;
  const failure = (reason?: string | number) => verificationFailure(engine, operation, reason);
  if (!api.request || !id) return yield* Effect.fail(failure());
  const name = nativeSnapshotImage(id);
  const response = yield* api.request({ method: "GET", path: `/images/${encodeURIComponent(name)}/json` });
  if (response.status === 404) return undefined;
  if (response.status !== 200) return yield* Effect.fail(failure(response.status));
  const image = yield* Schema.decodeUnknownEffect(SnapshotImage)(response.body).pipe(
    mapFailures(() => failure("The container engine returned an invalid snapshot image description.")),
  );
  // Older catalogued images may lack snapshot labels. Never accept contradictory evidence.
  const labels = image.Config?.Labels ?? {};
  if (
    image.RepoTags.length !== 1 ||
    image.RepoTags[0] !== name ||
    labels[VOLUME_OWNER_LABEL] !== undefined ||
    labels[VOLUME_SELECTOR_LABEL] !== undefined ||
    (labels[SNAPSHOT_ID_LABEL] !== undefined && labels[SNAPSHOT_ID_LABEL] !== id) ||
    (labels[PROVIDER_LABEL] !== undefined && labels[PROVIDER_LABEL] !== providerId) ||
    (labels[VOLUME_SNAPSHOT_LABEL] !== undefined && labels[VOLUME_SNAPSHOT_LABEL] !== "TRUE")
  )
    return yield* Effect.fail(failure("The snapshot image has conflicting tags or ownership labels."));
  return { digest: image.Id, sizeBytes: image.Size, labels };
});

const requireMissingImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  digest: SnapshotImageId,
  operation: SnapshotOperation | SnapshotWrite,
) {
  if (!engine.api.request) return yield* Effect.fail(verificationFailure(engine, operation));
  const response = yield* engine.api.request({
    method: "GET",
    path: `/images/${encodeURIComponent(catalogImageId(digest))}/json`,
  });
  if (response.status !== 404)
    return yield* Effect.fail(
      verificationFailure(
        engine,
        operation,
        response.status === 200
          ? "The snapshot tag is gone, but the recorded image still exists."
          : response.status,
      ),
    );
});

export const inspectSnapshotImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
  operation: SnapshotOperation,
) {
  const failure = (reason: string) => verificationFailure(engine, operation, reason);
  if (snapshot.provider !== engine.providerId)
    return yield* Effect.fail(
      new VolumeOperationError({
        providerId: engine.providerId,
        operation,
        message: "Snapshot belongs to a different provider.",
        remediation: `${operation === "removeVolumeSnapshot" ? "Remove" : "Restore"} this snapshot with provider ${snapshot.provider}.`,
      }),
    );
  if (
    snapshot.format !== "native" ||
    !Schema.is(SnapshotImageId)(snapshot.digest) ||
    !Schema.is(ImageSize)(snapshot.sizeBytes)
  )
    return yield* Effect.fail(failure("The saved native snapshot reference is invalid."));
  const image = yield* readSnapshotImage(engine, snapshot.id, operation);
  if (!image) {
    if (operation !== "restoreVolume") yield* requireMissingImage(engine, snapshot.digest, operation);
    return undefined;
  }
  if (!sameImageId(image.digest, snapshot.digest) || image.sizeBytes !== snapshot.sizeBytes)
    return yield* Effect.fail(failure("The saved snapshot image or its size has changed."));
  return image.digest;
});

export const deleteSnapshotImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  image: { readonly id: string; readonly digest: SnapshotImageId },
  operation: "removeVolumeSnapshot" | "snapshotVolume.rollback",
) {
  const request = engine.api.request;
  if (!request) return yield* Effect.fail(verificationFailure(engine, operation));
  const response = yield* request({
    method: "DELETE",
    path: `/images/${requestImageId(image.digest)}?noprune=true`,
  });
  if (response.status === 404) {
    // A raced 404 is not proof that the name and its recorded image have both disappeared.
    if (yield* readSnapshotImage(engine, image.id, operation))
      return yield* Effect.fail(verificationFailure(engine, operation));
    return yield* requireMissingImage(engine, image.digest, operation);
  }
  if (response.status !== 200 && response.status !== 204)
    return yield* Effect.fail(verificationFailure(engine, operation, response.status));
});

const ImageList = Schema.Array(
  Schema.Struct({
    Id: SnapshotImageId,
    Size: ImageSize,
    Created: Schema.Number,
    RepoTags: Schema.NullOr(Schema.Array(Schema.String)),
    Labels,
  }),
);

export const listNativeSnapshots = Effect.fn("ProviderDataPlane.listVolumeSnapshots")(function* (
  options: ProviderDataPlaneOptions,
) {
  if (options.capabilities.volumeSnapshot !== "native") return [];
  const failure = () =>
    verificationFailure(options, "listVolumeSnapshots", "Provider snapshot image listing failed.");
  if (options.api.request === undefined) return yield* Effect.fail(failure());
  const response = yield* options.api.request({
    method: "GET",
    path: `/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: [`${nativeSnapshotRepo}:*`] }))}`,
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(verificationFailure(options, "listVolumeSnapshots", response.status));
  }
  const images = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ImageList))(response.body).pipe(
    mapFailures(failure),
  );
  const artifacts: VolumeSnapshotArtifact[] = [];
  for (const image of images) {
    const tag = image.RepoTags?.find((tag) => tag.startsWith(`${nativeSnapshotRepo}:`));
    if (tag === undefined) continue;
    const labels = image.Labels ?? {};
    artifacts.push({
      ref: {
        provider: options.providerId,
        id: labels[SNAPSHOT_ID_LABEL] ?? tag.slice(nativeSnapshotRepo.length + 1),
        digest: catalogImageId(image.Id),
        sizeBytes: image.Size,
        format: "native",
      },
      createdAt: DateTime.makeUnsafe(image.Created * 1000),
      labels,
    });
  }
  return artifacts;
});
