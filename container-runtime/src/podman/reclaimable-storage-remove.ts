import type { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId, type ReclaimableStorageItem } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { type EngineHttpApi, type ProviderErrorContext, isSuccessStatus } from "../engine-api.ts";
import { apiResponseFailure, missingApi } from "../engine-errors.ts";
import { listImageSummaries } from "../image-list.ts";
import { removeContainerArtifact } from "../image-remove.ts";
import { apiReasonFromBody, redactorFor } from "../redact.ts";
import {
  ImageInspect,
  type PodmanReclaimableOutcome,
  REMOVE_OPERATION,
  VolumeInspect,
  bareImageId,
  decodeBody,
  isSnapshotImage,
  realTags,
  sendRequest,
} from "./reclaimable-storage-model.ts";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "./storage-identity.ts";

const isReservedVolume = (item: ReclaimableStorageItem): boolean =>
  item.kind === "anonymous-volume" &&
  (item.id === PODMAN_STORAGE_IDENTITY_VOLUME || item.name === PODMAN_STORAGE_IDENTITY_VOLUME);

const failedOutcome = (
  ctx: ProviderErrorContext,
  kind: ReclaimableStorageItem["kind"],
  id: string,
  error: { readonly message: string },
): PodmanReclaimableOutcome => ({
  kind,
  id,
  outcome: "failed",
  reason: redactorFor(ctx).redactString(error.message),
});

const inspectImageTags = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  id: string,
): Effect.fn.Return<"absent" | "tagged" | "untagged", ProviderUnavailableError | ProviderInternalError> {
  const response = yield* sendRequest(api, ctx, REMOVE_OPERATION, {
    method: "GET",
    path: `/images/${encodeURIComponent(id)}/json`,
  });
  if (response.status === 404) return "absent";
  if (!isSuccessStatus(response.status)) {
    return yield* Effect.fail(
      apiResponseFailure(
        ctx,
        REMOVE_OPERATION,
        response,
        `Image inspect failed with HTTP ${response.status}.`,
      ),
    );
  }
  const image = yield* decodeBody(
    ImageInspect,
    response.body,
    ctx,
    REMOVE_OPERATION,
    "Image inspect returned invalid image data.",
  );
  return realTags(image.RepoTags).length === 0 ? "untagged" : "tagged";
});

const removeVolume = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  id: string,
): Effect.fn.Return<PodmanReclaimableOutcome, ProviderUnavailableError | ProviderInternalError> {
  const inspected = yield* sendRequest(api, ctx, REMOVE_OPERATION, {
    method: "GET",
    path: `/libpod/volumes/${encodeURIComponent(id)}/json`,
  });
  if (inspected.status === 404) return { kind: "anonymous-volume", id, outcome: "absent" };
  if (!isSuccessStatus(inspected.status)) {
    return yield* Effect.fail(
      apiResponseFailure(
        ctx,
        REMOVE_OPERATION,
        inspected,
        `Volume inspection failed with HTTP ${inspected.status}.`,
      ),
    );
  }
  const volume = yield* decodeBody(
    VolumeInspect,
    inspected.body,
    ctx,
    REMOVE_OPERATION,
    "Volume inspection returned invalid volume data.",
  );
  if (volume.Name !== id || volume.Anonymous !== true) {
    return {
      kind: "anonymous-volume",
      id,
      outcome: "changed",
      reason: "The volume is no longer an anonymous volume.",
    };
  }
  const response = yield* sendRequest(api, ctx, REMOVE_OPERATION, {
    method: "DELETE",
    path: `/libpod/volumes/${encodeURIComponent(id)}`,
  });
  if (response.status === 404) return { kind: "anonymous-volume", id, outcome: "absent" };
  if (response.status === 409) {
    return {
      kind: "anonymous-volume",
      id,
      outcome: "in-use",
      reason: apiReasonFromBody(response, redactorFor(ctx)) ?? "Volume is in use.",
    };
  }
  if (!isSuccessStatus(response.status)) {
    return yield* Effect.fail(
      apiResponseFailure(
        ctx,
        REMOVE_OPERATION,
        response,
        `Volume removal failed with HTTP ${response.status}.`,
      ),
    );
  }
  return { kind: "anonymous-volume", id, outcome: "removed" };
});

const removeImages = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  ids: ReadonlyArray<string>,
): Effect.fn.Return<ReadonlyMap<string, PodmanReclaimableOutcome>> {
  const outcomes = new Map<string, PodmanReclaimableOutcome>();
  const pending = new Set(ids);
  const maxRounds = ids.length + 1;
  for (let round = 0; round < maxRounds && pending.size > 0; round += 1) {
    const listed = yield* Effect.result(listImageSummaries(api, undefined, ctx, { dangling: true }));
    if (Result.isFailure(listed)) {
      for (const id of pending) {
        outcomes.set(id, failedOutcome(ctx, "untagged-image", id, listed.failure));
      }
      pending.clear();
      break;
    }
    const rows = listed.success;
    const protectedImages = new Set(
      rows.filter((row) => isSnapshotImage(row)).map((row) => bareImageId(row.Id)),
    );
    const dangling = new Set(rows.filter((row) => !isSnapshotImage(row)).map((row) => bareImageId(row.Id)));
    let removedThisRound = 0;
    for (const id of [...pending]) {
      if (protectedImages.has(id)) {
        outcomes.set(id, {
          kind: "untagged-image",
          id,
          outcome: "changed",
          reason: "A volume snapshot owns this image.",
        });
        pending.delete(id);
        continue;
      }
      if (!dangling.has(id)) continue;
      const inspected = yield* Effect.result(inspectImageTags(api, ctx, id));
      if (Result.isFailure(inspected)) {
        outcomes.set(id, failedOutcome(ctx, "untagged-image", id, inspected.failure));
        pending.delete(id);
        continue;
      }
      if (inspected.success === "absent") {
        outcomes.set(id, { kind: "untagged-image", id, outcome: "absent" });
        pending.delete(id);
        continue;
      }
      if (inspected.success === "tagged") {
        outcomes.set(id, {
          kind: "untagged-image",
          id,
          outcome: "changed",
          reason: "The image is tagged again.",
        });
        pending.delete(id);
        continue;
      }
      const attempted = yield* Effect.result(
        removeContainerArtifact(
          api,
          { providerId: ProviderId.make(ctx.providerId), ref: id, pruneParents: false },
          ctx,
        ),
      );
      if (Result.isFailure(attempted)) {
        outcomes.set(id, failedOutcome(ctx, "untagged-image", id, attempted.failure));
        pending.delete(id);
        continue;
      }
      const removal = attempted.success;
      switch (removal.kind) {
        case "removed":
          outcomes.set(id, { kind: "untagged-image", id, outcome: "removed" });
          pending.delete(id);
          removedThisRound += 1;
          break;
        case "absent":
          outcomes.set(id, { kind: "untagged-image", id, outcome: "absent" });
          pending.delete(id);
          break;
        case "in-use":
          outcomes.set(id, {
            kind: "untagged-image",
            id,
            outcome: "in-use",
            reason: removal.reason,
          });
          pending.delete(id);
          break;
        default: {
          const exhaustive: never = removal;
          return exhaustive;
        }
      }
    }
    if (removedThisRound === 0) break;
  }
  for (const id of pending) {
    outcomes.set(id, {
      kind: "untagged-image",
      id,
      outcome: "changed",
      reason: "The engine did not report the image as dangling.",
    });
  }
  return outcomes;
});

export const removePodmanReclaimableStorage = Effect.fn("PodmanReclaimableStorage.remove")(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  items: ReadonlyArray<ReclaimableStorageItem>,
): Effect.fn.Return<
  ReadonlyArray<PodmanReclaimableOutcome>,
  ProviderUnavailableError | ProviderInternalError
> {
  if (api.request === undefined) return yield* Effect.fail(missingApi(ctx, REMOVE_OPERATION));
  const volumes = [
    ...new Set(
      items
        .filter((item) => item.kind === "anonymous-volume" && !isReservedVolume(item))
        .map((item) => item.id),
    ),
  ];
  const images = [...new Set(items.filter((item) => item.kind === "untagged-image").map((item) => item.id))];
  const volumeOutcomes = yield* Effect.forEach(
    volumes,
    (id) =>
      removeVolume(api, ctx, id).pipe(
        Effect.result,
        Effect.map((result) =>
          Result.isSuccess(result)
            ? result.success
            : failedOutcome(ctx, "anonymous-volume", id, result.failure),
        ),
      ),
    { concurrency: 4 },
  );
  const imageOutcomes = yield* removeImages(api, ctx, images);
  const byKey = new Map<string, PodmanReclaimableOutcome>();
  for (const outcome of volumeOutcomes) byKey.set(`${outcome.kind}:${outcome.id}`, outcome);
  for (const [id, outcome] of imageOutcomes) byKey.set(`${outcome.kind}:${id}`, outcome);
  return items.map((item) => {
    if (isReservedVolume(item))
      return {
        kind: item.kind,
        id: item.id,
        outcome: "changed",
        reason: "Podman storage identity metadata is reserved.",
      };
    const key = `${item.kind}:${item.id}`;
    const outcome = byKey.get(key);
    if (outcome !== undefined) return outcome;
    return {
      kind: item.kind,
      id: item.id,
      outcome: "changed" as const,
      reason: "The engine did not report the item as removable.",
    };
  });
});
