import { mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeSnapshotArtifact, VolumeSnapshotRef } from "@lando/sdk/schema";
import { DateTime, Effect, Schema } from "effect";
import type { DataPlaneApiClient, ProviderDataPlaneOptions } from "./data-plane.ts";
import type { PodmanApiClient } from "./engine-api.ts";
import { podmanEngineIdentity } from "./engine-identity.ts";
import { sameImageId } from "./image-pull.ts";
import { SNAPSHOT_ID_LABEL } from "./labels.ts";

export const nativeSnapshotRepo = "localhost/lando-volume-snapshot";
export const nativeSnapshotTag = (id: string) => id.replace(/[^a-zA-Z0-9_.-]/gu, "-").toLowerCase();
export const nativeSnapshotImage = (id: string) => `${nativeSnapshotRepo}:${nativeSnapshotTag(id)}`;
const isSnapshotImageId = (id: string) => /^(?:sha256:)?[0-9a-f]{64}$/u.test(id);

const SnapshotImage = Schema.fromJsonString(
  Schema.Struct({ Id: Schema.String, Size: Schema.Number, RepoTags: Schema.Array(Schema.String) }),
);

const verificationFailure =
  (snapshot: VolumeSnapshotRef, operation: "inspectVolumeSnapshot" | "removeVolumeSnapshot") =>
  (cause: unknown) =>
    new VolumeOperationError({
      providerId: snapshot.provider,
      operation,
      message: "The native snapshot or its recording engine could not be verified.",
      remediation: "Reconnect the original engine and check the saved snapshot image before retrying.",
      cause,
    });

export const inspectSnapshotImage = Effect.fnUntraced(function* (
  api: DataPlaneApiClient,
  snapshot: VolumeSnapshotRef,
  operation: "inspectVolumeSnapshot" | "removeVolumeSnapshot",
) {
  const failure = verificationFailure(snapshot, operation);
  const request = api.request;
  if (!request || snapshot.format !== "native" || !isSnapshotImageId(snapshot.digest))
    return yield* Effect.fail(failure("Missing API or invalid native image reference."));
  const inspect = (ref: string) =>
    request({ method: "GET", path: `/images/${encodeURIComponent(ref)}/json` });
  const name = nativeSnapshotImage(snapshot.id);
  const tag = yield* inspect(name);
  if (tag.status === 200) {
    const image = yield* Schema.decodeUnknownEffect(SnapshotImage)(tag.body).pipe(mapFailures(failure));
    if (
      !sameImageId(image.Id, snapshot.digest) ||
      image.Size !== snapshot.sizeBytes ||
      image.RepoTags.length !== 1 ||
      image.RepoTags[0] !== name
    )
      return yield* Effect.fail(failure("Snapshot image changed or carries other tags."));
    return "present" as const;
  }
  if (tag.status !== 404 || (yield* inspect(snapshot.digest)).status !== 404) {
    return yield* Effect.fail(failure("Cannot prove that both the tag and image are absent."));
  }
  return "absent" as const;
});

export const inspectPodmanSnapshot = Effect.fn("RuntimeProvider.inspectVolumeSnapshot")(function* (
  api: PodmanApiClient,
  endpoint: string,
  snapshot: VolumeSnapshotRef,
) {
  const failure = verificationFailure(snapshot, "inspectVolumeSnapshot");
  const engine = podmanEngineIdentity(yield* api.info, endpoint);
  if (!engine) return yield* Effect.fail(failure("Unknown snapshot engine."));
  const status = yield* inspectSnapshotImage(api, snapshot, "inspectVolumeSnapshot");
  if (podmanEngineIdentity(yield* api.info, endpoint)?.fingerprint !== engine.fingerprint)
    return yield* Effect.fail(failure("The snapshot engine changed during inspection."));
  return { engine, status };
});

const ImageList = Schema.Array(
  Schema.Struct({
    Id: Schema.String,
    Size: Schema.Number,
    Created: Schema.Number,
    RepoTags: Schema.NullOr(Schema.Array(Schema.String)),
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
);

export const listNativeSnapshots = Effect.fn("ProviderDataPlane.listVolumeSnapshots")(function* (
  options: ProviderDataPlaneOptions,
) {
  if (options.capabilities.volumeSnapshot !== "native") return [];
  const failure = (cause: unknown) =>
    new VolumeOperationError({
      providerId: options.providerId,
      operation: "listVolumeSnapshots",
      message: "Provider snapshot image listing failed.",
      remediation: "Check provider runtime health with lando doctor and retry.",
      cause,
    });
  if (options.api.request === undefined) return yield* Effect.fail(failure("Missing API client"));
  const response = yield* options.api.request({
    method: "GET",
    path: `/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: [`${nativeSnapshotRepo}:*`] }))}`,
  });
  if (response.status < 200 || response.status >= 300) {
    return yield* Effect.fail(failure(options.redactor.redactValue(response)));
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
        digest: image.Id,
        sizeBytes: image.Size,
        format: "native",
      },
      createdAt: DateTime.makeUnsafe(image.Created * 1000),
      labels,
    });
  }
  return artifacts;
});
