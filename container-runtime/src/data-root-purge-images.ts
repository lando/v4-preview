import { mapFailures } from "@lando/sdk/command-result";
import { ProviderId } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import type { EngineHttpApi, EngineHttpRequest, ProviderErrorContext } from "./engine-api.ts";
import { missingRequest } from "./engine-errors.ts";
import { BUILT_ARTIFACT_PREFIX, BUILT_ARTIFACT_STORE_LABEL } from "./image-build.ts";
import { listBuildBaseNames, listImageSummaries, normalizeImageRef } from "./image-list.ts";
import { removeContainerArtifact } from "./image-remove.ts";

const Image = Schema.fromJsonString(
  Schema.Struct({
    Id: Schema.NonEmptyString,
    RepoTags: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    Config: Schema.Struct({
      Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    }),
  }),
);
const bareImageId = (id: string) => id.replace(/^sha256:/u, "");
const imageTags = (image: { readonly RepoTags?: readonly string[] | null }) =>
  (image.RepoTags ?? []).filter((tag) => tag !== "<none>:<none>");

type ImageSweepOutcome =
  | { readonly kind: "cleared" }
  | { readonly kind: "retained"; readonly reason: string }
  | { readonly kind: "blocked"; readonly reason: string };

export const makeDataRootPurgeImages = (
  api: EngineHttpApi,
  ctx: ProviderErrorContext,
  input: {
    readonly buildStore: string;
    readonly read: (
      request: EngineHttpRequest,
      absentOk?: boolean,
    ) => ReturnType<NonNullable<EngineHttpApi["request"]>>;
    readonly listUsers: (
      id: string,
    ) => Effect.Effect<readonly string[], Effect.Error<ReturnType<NonNullable<EngineHttpApi["request"]>>>>;
  },
) => {
  const { buildStore, read, listUsers } = input;
  const prefix = `${BUILT_ARTIFACT_PREFIX}${buildStore}-`;
  const images = listImageSummaries(api, { labels: { [BUILT_ARTIFACT_STORE_LABEL]: buildStore } }, ctx, {
    all: true,
  });
  const buildBases = listBuildBaseNames(api, buildStore, ctx);
  const hasCandidates = Effect.gen(function* () {
    if ((yield* images).length > 0) return true;
    return (yield* buildBases).some((image) => imageTags(image).length > 0);
  });
  const inspect = Effect.fnUntraced(function* (ref: string) {
    const response = yield* read({ method: "GET", path: `/images/${encodeURIComponent(ref)}/json` }, true);
    if (response.status === 404) return undefined;
    return yield* Schema.decodeUnknownEffect(Image)(response.body).pipe(
      mapFailures(() => missingRequest(ctx, "uninstall.purge", `Invalid image inspection for ${ref}.`)),
    );
  });
  const owned = (image: typeof Image.Type, id: string) =>
    bareImageId(image.Id) === bareImageId(id) &&
    image.Config.Labels?.[BUILT_ARTIFACT_STORE_LABEL] === buildStore;
  const foreignTag = (tag: string) => !normalizeImageRef(tag).startsWith(prefix);

  const sweep = Effect.fnUntraced(function* () {
    const removed: string[] = [];
    const retained: string[] = [];
    const failed: string[] = [];
    const temporaryNames = (yield* buildBases).flatMap(imageTags);
    const candidates = new Map((yield* images).map((image) => [bareImageId(image.Id), image]));
    const children = new Map<string, Set<string>>();
    // Some engines remove the parent image record even if a child still uses its layers.
    // Inspect the daemon's dependency edges, but never use unscoped results as deletion candidates.
    const observed = [...candidates.values()].some((image) => imageTags(image).length === 0)
      ? yield* listImageSummaries(api, undefined, ctx, { all: true })
      : [];
    for (const { Id, ParentId } of [...observed, ...candidates.values()]) {
      if (!ParentId) continue;
      const parent = bareImageId(ParentId);
      if (!candidates.has(parent)) continue;
      const dependents = children.get(parent) ?? new Set<string>();
      dependents.add(bareImageId(Id));
      children.set(parent, dependents);
    }

    const remove = (id: string) =>
      Effect.gen(function* (): Effect.fn.Return<ImageSweepOutcome, Effect.Error<ReturnType<typeof inspect>>> {
        const image = yield* inspect(id);
        if (!image) return { kind: "cleared" };
        if (!owned(image, id)) return { kind: "retained", reason: "build-store ownership changed" };
        const tags = imageTags(image);
        if (tags.some(foreignTag)) return { kind: "retained", reason: "foreign tags" };
        if ((yield* listUsers(id)).length > 0) return { kind: "retained", reason: "in use" };
        let conflict: string | undefined;
        for (const ref of tags.length === 0 ? [id] : tags) {
          const fresh = yield* inspect(ref);
          if (!fresh) continue;
          if (!owned(fresh, id) || imageTags(fresh).some((tag) => foreignTag(tag) || ref === id)) {
            return { kind: "retained", reason: "identity or tags changed" };
          }
          const result = yield* removeContainerArtifact(
            api,
            { providerId: ProviderId.make(ctx.providerId), ref, pruneParents: false },
            ctx,
          );
          switch (result.kind) {
            case "removed":
              removed.push(`image ${ref}`);
              break;
            case "in-use":
              conflict = result.reason;
              break;
            case "absent":
              break;
            default:
              return result satisfies never;
          }
        }
        return conflict === undefined ? { kind: "cleared" } : { kind: "blocked", reason: conflict };
      });
    const cleared = new Set<string>();
    const pending = new Map(candidates);
    while (pending.size > 0) {
      const before = cleared.size;
      const blocked: string[] = [];
      for (const [key, { Id: id }] of pending) {
        if ([...(children.get(key) ?? [])].some((child) => !cleared.has(child))) {
          blocked.push(`image ${id}: dependent image remains`);
          continue;
        }
        const result = yield* Effect.result(remove(id));
        if (Result.isFailure(result)) {
          failed.push(`image ${id}: ${result.failure.message}`);
          pending.delete(key);
          continue;
        }
        switch (result.success.kind) {
          case "cleared":
            cleared.add(key);
            pending.delete(key);
            break;
          case "retained":
            retained.push(`image ${id}: ${result.success.reason}`);
            pending.delete(key);
            break;
          case "blocked":
            blocked.push(`image ${id}: ${result.success.reason}`);
            break;
          default:
            return result.success satisfies never;
        }
      }
      // Backends can omit ParentId. A refused delete may work once another candidate is gone.
      if (cleared.size === before) {
        retained.push(...blocked);
        break;
      }
    }
    for (const ref of temporaryNames) {
      const result = yield* Effect.result(
        removeContainerArtifact(
          api,
          { providerId: ProviderId.make(ctx.providerId), ref, pruneParents: false },
          ctx,
        ),
      );
      if (Result.isFailure(result)) failed.push(`temporary image name ${ref}: ${result.failure.message}`);
      else if (result.success.kind === "removed") removed.push(`temporary image name ${ref}`);
      else if (result.success.kind === "in-use")
        retained.push(`temporary image name ${ref}: ${result.success.reason}`);
    }
    return { removed, retained, failed };
  });
  return { images, hasCandidates, sweep };
};
