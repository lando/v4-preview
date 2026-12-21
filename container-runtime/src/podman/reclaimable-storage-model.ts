import { mapFailures } from "@lando/sdk/command-result";
import { ProviderInternalError, type ProviderUnavailableError } from "@lando/sdk/errors";
import type { ReclaimableStorageItem } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type {
  EngineHttpApi,
  EngineHttpRequest,
  EngineHttpResponse,
  ProviderErrorContext,
} from "../engine-api.ts";
import { missingApi } from "../engine-errors.ts";
import type { ImageSummary } from "../image-list.ts";
import { SNAPSHOT_ID_LABEL, SNAPSHOT_STORE_LABEL, VOLUME_SNAPSHOT_LABEL } from "../labels.ts";

export interface PodmanReclaimableInventory {
  readonly counts: {
    readonly anonymousVolume: number;
    readonly danglingImage: number;
  };
  readonly reportOnlyVolumes: readonly string[];
  readonly items?: ReadonlyArray<ReclaimableStorageItem>;
  readonly sizesPartial?: boolean;
}

export interface PodmanReclaimableOutcome {
  readonly kind: ReclaimableStorageItem["kind"];
  readonly id: string;
  readonly outcome: "removed" | "absent" | "changed" | "in-use";
  readonly reason?: string;
}

export const INSPECT_OPERATION = "inspectReclaimableStorage";
export const REMOVE_OPERATION = "removeReclaimableStorage";
export const DF_TIMEOUT = "10 seconds";

export const bareImageId = (id: string): string => id.replace(/^sha256:/u, "");
export const realTags = (tags: ReadonlyArray<string> | null | undefined): ReadonlyArray<string> =>
  (tags ?? []).filter((tag) => tag !== "<none>:<none>");
const snapshotLabels = (labels: Readonly<Record<string, string>> | null | undefined): boolean =>
  labels !== null &&
  labels !== undefined &&
  (labels[VOLUME_SNAPSHOT_LABEL] !== undefined ||
    labels[SNAPSHOT_ID_LABEL] !== undefined ||
    labels[SNAPSHOT_STORE_LABEL] !== undefined);
export const isSnapshotImage = (row: {
  readonly Labels?: Readonly<Record<string, string>> | null;
}): boolean => snapshotLabels(row.Labels);

const VolumeRowSchema = Schema.Struct({
  Name: Schema.NonEmptyString,
  Anonymous: Schema.optionalKey(Schema.Boolean),
  Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
});
export type VolumeRow = typeof VolumeRowSchema.Type;
const VolumeRows = Schema.Union([
  Schema.Array(VolumeRowSchema),
  Schema.Struct({
    Volumes: Schema.optionalKey(Schema.NullOr(Schema.Array(VolumeRowSchema))),
  }),
]);
export const VolumeList = Schema.fromJsonString(VolumeRows);
export const VolumeInspect = Schema.fromJsonString(VolumeRowSchema);
export const ImageInspect = Schema.fromJsonString(
  Schema.Struct({
    RepoTags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  }),
);

const malformed = (ctx: ProviderErrorContext, operation: string, message: string) =>
  new ProviderInternalError({
    providerId: ctx.providerId,
    operation,
    message,
    remediation: ctx.remediation,
  });

export const decodeBody = <A, I>(
  schema: Schema.Codec<A, I>,
  body: string,
  ctx: ProviderErrorContext,
  operation: string,
  message: string,
) => Schema.decodeUnknownEffect(schema)(body).pipe(mapFailures(() => malformed(ctx, operation, message)));

export const sendRequest = Effect.fnUntraced(function* (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  operation: string,
  request: EngineHttpRequest,
): Effect.fn.Return<EngineHttpResponse, ProviderUnavailableError | ProviderInternalError> {
  if (api.request === undefined) return yield* Effect.fail(missingApi(ctx, operation));
  return yield* api.request(request);
});

export const buildImageChain = (
  rows: ReadonlyArray<ImageSummary>,
  protectedIds: ReadonlySet<string> = new Set(),
) => {
  const byId = new Map<string, ImageSummary>();
  for (const row of rows) {
    const id = bareImageId(row.Id);
    if (id.length > 0 && !byId.has(id)) byId.set(id, row);
  }
  const children = new Map<string, Set<string>>();
  for (const [id, row] of byId) {
    if (row.ParentId === undefined || row.ParentId === null || row.ParentId.length === 0) continue;
    const parent = bareImageId(row.ParentId);
    if (!byId.has(parent)) continue;
    const set = children.get(parent) ?? new Set<string>();
    set.add(id);
    children.set(parent, set);
  }
  const chain = new Set<string>();
  let danglingCount = 0;
  for (const [id, row] of byId) {
    if (row.Dangling !== true || protectedIds.has(id)) continue;
    chain.add(id);
    danglingCount += 1;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, row] of byId) {
      if (chain.has(id) || protectedIds.has(id) || realTags(row.RepoTags).length > 0) continue;
      const dependents = children.get(id);
      if (dependents === undefined || dependents.size === 0) continue;
      if (![...dependents].every((child) => chain.has(child))) continue;
      chain.add(id);
      changed = true;
    }
  }
  return { chain, byId, danglingCount };
};
