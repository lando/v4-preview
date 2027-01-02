import type { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { ReclaimableStorageItem } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import type { EngineHttpApi, ProviderErrorContext } from "../engine-api.ts";
import { isSuccessStatus } from "../engine-api.ts";
import { apiResponseFailure } from "../engine-errors.ts";
import { encodeEngineFilters } from "../engine-json.ts";
import { listImageSummaries } from "../image-list.ts";
import { VOLUME_OWNER_LABEL } from "../volume-ownership.ts";
import {
  DF_TIMEOUT,
  INSPECT_OPERATION,
  type PodmanReclaimableInventory,
  VolumeList,
  type VolumeRow,
  bareImageId,
  buildImageChain,
  decodeBody,
  isSnapshotImage,
  sendRequest,
} from "./reclaimable-storage-model.ts";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "./storage-identity.ts";

const DiskUsage = Schema.fromJsonString(
  Schema.Struct({
    Images: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            ImageID: Schema.optionalKey(Schema.String),
            UniqueSize: Schema.optionalKey(Schema.Number),
          }),
        ),
      ),
    ),
    Volumes: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            VolumeName: Schema.optionalKey(Schema.String),
            Size: Schema.optionalKey(Schema.Number),
          }),
        ),
      ),
    ),
  }),
);

const listDanglingVolumes = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
): Effect.fn.Return<ReadonlyArray<VolumeRow>, ProviderUnavailableError | ProviderInternalError> {
  const filters = encodeEngineFilters({ dangling: ["true"] });
  const response = yield* sendRequest(api, ctx, INSPECT_OPERATION, {
    method: "GET",
    path: `/libpod/volumes/json?filters=${filters}`,
  });
  if (!isSuccessStatus(response.status)) {
    return yield* Effect.fail(
      apiResponseFailure(
        ctx,
        INSPECT_OPERATION,
        response,
        `Dangling volume listing failed with HTTP ${response.status}.`,
      ),
    );
  }
  const rows = yield* decodeBody(
    VolumeList,
    response.body,
    ctx,
    INSPECT_OPERATION,
    "Dangling volume listing returned invalid volume data.",
  );
  const volumes: readonly VolumeRow[] =
    "Volumes" in rows ? (rows.Volumes ?? []) : Array.isArray(rows) ? rows : [];
  return volumes.filter((row) => row.Name !== PODMAN_STORAGE_IDENTITY_VOLUME);
});

const diskUsage = Effect.fnUntraced(function* (api: EngineHttpApi) {
  if (api.request === undefined) return undefined;
  const response = yield* api
    .request({ method: "GET", path: "/libpod/system/df" })
    .pipe(Effect.timeout(DF_TIMEOUT), Effect.result);
  if (Result.isFailure(response) || !isSuccessStatus(response.success.status)) return undefined;
  const parsed = yield* Schema.decodeUnknownEffect(DiskUsage)(response.success.body).pipe(Effect.result);
  if (Result.isFailure(parsed)) return undefined;
  const volumeSizes = new Map<string, number>();
  for (const row of parsed.success.Volumes ?? []) {
    if (row.VolumeName !== undefined && row.Size !== undefined && Number.isFinite(row.Size)) {
      volumeSizes.set(row.VolumeName, row.Size);
    }
  }
  const imageSizes = new Map<string, number>();
  for (const row of parsed.success.Images ?? []) {
    if (row.ImageID !== undefined && row.UniqueSize !== undefined && Number.isFinite(row.UniqueSize)) {
      imageSizes.set(bareImageId(row.ImageID), row.UniqueSize);
    }
  }
  return { volumeSizes, imageSizes };
});

export const inspectPodmanReclaimableStorage = Effect.fn("PodmanReclaimableStorage.inspect")(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  options: { readonly detail: "summary" | "full"; readonly sizes: boolean },
): Effect.fn.Return<PodmanReclaimableInventory, ProviderUnavailableError | ProviderInternalError> {
  const volumeRows = yield* listDanglingVolumes(api, ctx);
  const anonymousVolumes = volumeRows.filter((row) => row.Anonymous === true);
  const reportOnlyVolumes = volumeRows
    .filter((row) => row.Anonymous !== true && row.Labels?.[VOLUME_OWNER_LABEL] === undefined)
    .map((row) => row.Name);
  if (options.detail === "summary") {
    const images = yield* listImageSummaries(api, undefined, ctx, { dangling: true });
    const danglingImage = images.filter((row) => !isSnapshotImage(row)).length;
    return {
      counts: { anonymousVolume: anonymousVolumes.length, danglingImage },
      reportOnlyVolumes,
    };
  }
  const images = yield* listImageSummaries(api, undefined, ctx, { all: true });
  const protectedImages = new Set(
    images.filter((row) => isSnapshotImage(row)).map((row) => bareImageId(row.Id)),
  );
  const { chain, byId, danglingCount } = buildImageChain(images, protectedImages);
  const sizes = options.sizes ? yield* diskUsage(api) : undefined;
  let sizesPartial = false;
  const items: ReclaimableStorageItem[] = [];
  for (const row of anonymousVolumes) {
    const size = sizes?.volumeSizes.get(row.Name);
    if (options.sizes && size === undefined) sizesPartial = true;
    items.push({
      kind: "anonymous-volume",
      id: row.Name,
      name: row.Name,
      ...(size === undefined ? {} : { sizeBytes: size }),
    });
  }
  for (const id of [...chain].sort()) {
    const row = byId.get(id);
    if (row === undefined) continue;
    const parent =
      row.ParentId === undefined || row.ParentId === null ? undefined : bareImageId(row.ParentId);
    const size = sizes?.imageSizes.get(id);
    if (options.sizes && size === undefined) sizesPartial = true;
    items.push({
      kind: "untagged-image",
      id,
      name: id,
      ...(parent !== undefined && chain.has(parent) ? { parent } : {}),
      ...(size === undefined ? {} : { sizeBytes: size }),
    });
  }
  items.sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
  return {
    counts: { anonymousVolume: anonymousVolumes.length, danglingImage: danglingCount },
    reportOnlyVolumes,
    items,
    ...(sizesPartial ? { sizesPartial: true } : {}),
  };
});
