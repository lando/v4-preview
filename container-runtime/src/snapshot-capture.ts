import { randomUUID } from "node:crypto";
import { annotateFailureRole, mapFailures } from "@lando/sdk/command-result";
import type { VolumeSnapshotSpec } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Duration, Effect, Exit, Schema } from "effect";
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
import {
  CurrentSnapshotObservation,
  type SnapshotEngine,
  bindSnapshotEngine,
  confirmSnapshotEngine,
  verificationFailure,
} from "./snapshot-engine.ts";
import {
  SnapshotImageId,
  catalogImageId,
  deleteSnapshotImage,
  nativeSnapshotRepo,
  nativeSnapshotTag,
  readSnapshotImage,
  requireMissingImage,
} from "./snapshot-image-store.ts";

const CommitReceipt = Schema.fromJsonString(Schema.Struct({ Id: SnapshotImageId }));
type CaptureResult = Effect.Effect<SnapshotImageId, ProviderError>;

export const captureSnapshotImage = Effect.fnUntraced(function* (
  connection: SnapshotEngine,
  spec: VolumeSnapshotSpec,
  withHelper: (
    commit: (container: string) => CaptureResult,
    confirmEngine: Effect.Effect<void, ProviderError>,
  ) => CaptureResult,
) {
  const { providerId, api } = connection;
  const id = spec.snapshotId ?? `${spec.volume.store}-snapshot-${randomUUID()}`;
  const failure = (reason?: number | string) => verificationFailure(connection, "snapshotVolume", reason);
  if (!id || !api.request) return yield* Effect.fail(failure());
  const request = api.request;
  const observation = yield* CurrentSnapshotObservation;
  const observed = observation?.source === "capture" ? observation.identity : undefined;
  const engine = yield* bindSnapshotEngine(connection, "snapshotVolume", observed);
  const confirmEngine = confirmSnapshotEngine(engine, "snapshotVolume");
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
    yield* confirmEngine;
    // A lost reply can hide a successful commit. Only this attempt's observed labels
    // can authorize cleanup until we have the engine's immutable receipt.
    rollback = Effect.gen(function* () {
      yield* confirmSnapshotEngine(engine, "snapshotVolume.rollback");
      const image = yield* readSnapshotImage(engine, id, "snapshotVolume.rollback");
      if (!image)
        return yield* requireMissingImage(
          engine,
          { id, attempt: labels[SNAPSHOT_ATTEMPT_LABEL] },
          "snapshotVolume.rollback",
        );
      if (matchesAttempt(image.labels))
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
    yield* confirmEngine;
    rollback = deleteSnapshotImage(engine, { id, digest }, "snapshotVolume.rollback");
    return digest;
  });

  return yield* Effect.gen(function* () {
    const receipt = yield* withHelper(commit, confirmEngine);
    const image = yield* readSnapshotImage(engine, id, "snapshotVolume");
    if (!image || !sameImageId(receipt, image.digest) || !matchesAttempt(image.labels))
      return yield* Effect.fail(
        failure("The saved snapshot does not match the committed image or its labels."),
      );
    yield* confirmEngine;
    return {
      provider: providerId,
      engine: engine.identity,
      id,
      digest: catalogImageId(receipt),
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
