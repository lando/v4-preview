import { randomUUID } from "node:crypto";
import { annotateFailureRole, mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeSnapshotArtifact, VolumeSnapshotRef, VolumeSnapshotSpec } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { DateTime, Duration, Effect, Exit, Schema } from "effect";
import type { ProviderDataPlaneOptions } from "./data-plane.ts";
import type { PodmanApiClient } from "./engine-api.ts";
import { podmanEngineIdentity } from "./engine-identity.ts";
import { sameImageId } from "./image-pull.ts";
import {
  APP_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ATTEMPT_LABEL,
  SNAPSHOT_ID_LABEL,
  STORE_LABEL,
  VOLUME_OWNER_LABEL,
  VOLUME_SELECTOR_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "./labels.ts";

const nativeSnapshotRepo = "localhost/lando-volume-snapshot";
const nativeSnapshotTag = (id: string) => id.replace(/[^a-zA-Z0-9_.-]/gu, "-").toLowerCase();
const nativeSnapshotImage = (id: string) => `${nativeSnapshotRepo}:${nativeSnapshotTag(id)}`;
const SnapshotImageId = Schema.String.check(Schema.isPattern(/^(?:sha256:)?[0-9a-f]{64}$/u)).pipe(
  Schema.brand("SnapshotImageId"),
);
type SnapshotImageId = typeof SnapshotImageId.Type;
const ImageSize = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const Labels = Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String)));
const fullId = (id: SnapshotImageId) => (id.startsWith("sha256:") ? id : `sha256:${id}`);
const imagePath = (id: SnapshotImageId) => `/images/${encodeURIComponent(fullId(id))}` as const;

const CommitReceipt = Schema.fromJsonString(Schema.Struct({ Id: SnapshotImageId }));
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
type Engine = Pick<ProviderDataPlaneOptions, "api" | "providerId"> & { readonly store?: string };
const verificationFailure = (
  { providerId, store }: Engine,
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

const readSnapshotImage = Effect.fnUntraced(function* (
  engine: Engine,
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
  engine: Engine,
  digest: SnapshotImageId,
  operation: SnapshotOperation | SnapshotWrite,
) {
  if (!engine.api.request) return yield* Effect.fail(verificationFailure(engine, operation));
  const response = yield* engine.api.request({ method: "GET", path: `${imagePath(digest)}/json` });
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

const inspectSnapshotImage = Effect.fnUntraced(function* (
  engine: Engine,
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

export const restoreSnapshotImage = Effect.fnUntraced(function* (
  engine: Engine,
  snapshot: VolumeSnapshotRef,
) {
  const digest = yield* inspectSnapshotImage(engine, snapshot, "restoreVolume");
  if (!digest)
    return yield* Effect.fail(
      verificationFailure(
        engine,
        "restoreVolume",
        "The saved snapshot image is missing from the local engine.",
      ),
    );
  return fullId(digest);
});

const deleteSnapshotImage = Effect.fnUntraced(function* (
  engine: Engine,
  image: { readonly id: string; readonly digest: SnapshotImageId },
  operation: "removeVolumeSnapshot" | "snapshotVolume.rollback",
) {
  const request = engine.api.request;
  if (!request) return yield* Effect.fail(verificationFailure(engine, operation));
  const response = yield* request({ method: "DELETE", path: `${imagePath(image.digest)}?noprune=true` });
  if (response.status === 404) {
    // A raced 404 is not proof that the name and its recorded image have both disappeared.
    if (yield* readSnapshotImage(engine, image.id, operation))
      return yield* Effect.fail(verificationFailure(engine, operation));
    return yield* requireMissingImage(engine, image.digest, operation);
  }
  if (response.status !== 200 && response.status !== 204)
    return yield* Effect.fail(verificationFailure(engine, operation, response.status));
});

export const removeSnapshotImage = Effect.fnUntraced(function* (engine: Engine, snapshot: VolumeSnapshotRef) {
  const digest = yield* inspectSnapshotImage(engine, snapshot, "removeVolumeSnapshot");
  if (digest) yield* deleteSnapshotImage(engine, { id: snapshot.id, digest }, "removeVolumeSnapshot");
});

type CaptureResult = Effect.Effect<SnapshotImageId, ProviderError>;

export const captureSnapshotImage = Effect.fnUntraced(function* (
  engine: Engine,
  spec: VolumeSnapshotSpec,
  withHelper: (commit: (container: string) => CaptureResult) => CaptureResult,
) {
  const { providerId, api } = engine;
  const id = spec.snapshotId ?? `${spec.volume.store}-snapshot-${randomUUID()}`;
  const failure = (reason?: number | string) => verificationFailure(engine, "snapshotVolume", reason);
  if (!id || !api.request) return yield* Effect.fail(failure());
  const request = api.request;
  const labels = {
    // Volume ownership labels prove a live volume's owner; they must never appear on an image.
    ...Object.fromEntries(
      Object.entries(spec.labels ?? {}).filter(
        ([key]) => key !== VOLUME_OWNER_LABEL && key !== VOLUME_SELECTOR_LABEL,
      ),
    ),
    [VOLUME_SNAPSHOT_LABEL]: "TRUE",
    [SNAPSHOT_ID_LABEL]: id,
    [APP_LABEL]: String(spec.volume.app),
    [STORE_LABEL]: spec.volume.store,
    [PROVIDER_LABEL]: providerId,
    [SNAPSHOT_ATTEMPT_LABEL]: randomUUID(),
  };
  const matchesAttempt = (observed: Readonly<Record<string, string>>) =>
    Object.entries(labels).every(([key, value]) => observed[key] === value);

  let rollback: Effect.Effect<void, ProviderError> | undefined;
  const commit = Effect.fnUntraced(function* (container: string) {
    // A lost reply can hide a successful commit. Only this attempt's observed labels
    // can authorize cleanup until we have the engine's immutable receipt.
    rollback = Effect.gen(function* () {
      const image = yield* readSnapshotImage(engine, id, "snapshotVolume.rollback");
      if (image && matchesAttempt(image.labels))
        yield* deleteSnapshotImage(engine, { id, digest: image.digest }, "snapshotVolume.rollback");
    });
    const response = yield* request({
      method: "POST",
      path: `/commit?container=${encodeURIComponent(container)}&repo=${encodeURIComponent(nativeSnapshotRepo)}&tag=${encodeURIComponent(nativeSnapshotTag(id))}`,
      body: { Labels: labels },
    });
    if (response.status !== 201) return yield* Effect.fail(failure(response.status));
    const { Id: digest } = yield* Schema.decodeUnknownEffect(CommitReceipt)(response.body).pipe(
      mapFailures(() => failure("The container engine did not return a valid snapshot image ID.")),
    );
    rollback = deleteSnapshotImage(engine, { id, digest }, "snapshotVolume.rollback");
    return digest;
  });

  return yield* Effect.gen(function* () {
    const receipt = yield* withHelper(commit);
    const image = yield* readSnapshotImage(engine, id, "snapshotVolume");
    if (!image || !sameImageId(receipt, image.digest) || !matchesAttempt(image.labels))
      return yield* Effect.fail(
        failure("The saved snapshot does not match the committed image or its labels."),
      );
    return {
      provider: providerId,
      id,
      digest: fullId(receipt),
      sizeBytes: image.sizeBytes,
      format: "native" as const,
    };
  }).pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit) || spec.snapshotId === undefined || !rollback) return Effect.void;
      return Effect.interruptible(rollback).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () =>
            Effect.fail(
              verificationFailure(
                engine,
                "snapshotVolume.rollback",
                "Removing the incomplete snapshot timed out.",
              ),
            ),
        }),
        Effect.catchCause((cause) => Effect.failCause(annotateFailureRole(cause, "rollback"))),
      );
    }),
  );
});

export const inspectPodmanSnapshot = Effect.fn("RuntimeProvider.inspectVolumeSnapshot")(function* (
  api: PodmanApiClient,
  endpoint: string,
  providerId: string,
  snapshot: VolumeSnapshotRef,
) {
  const failure = (reason?: string) =>
    verificationFailure({ api, providerId }, "inspectVolumeSnapshot", reason);
  if (snapshot.provider !== providerId) return yield* Effect.fail(failure());
  const engine = podmanEngineIdentity(yield* api.info, endpoint);
  if (!engine) return yield* Effect.fail(failure("The snapshot engine could not be identified."));
  const digest = yield* inspectSnapshotImage({ api, providerId }, snapshot, "inspectVolumeSnapshot");
  if (podmanEngineIdentity(yield* api.info, endpoint)?.fingerprint !== engine.fingerprint)
    return yield* Effect.fail(failure("The snapshot engine changed during inspection."));
  return { engine, status: digest === undefined ? ("absent" as const) : ("present" as const) };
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
        digest: fullId(image.Id),
        sizeBytes: image.Size,
        format: "native",
      },
      createdAt: DateTime.makeUnsafe(image.Created * 1000),
      labels,
    });
  }
  return artifacts;
});
