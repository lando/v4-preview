import { serviceImagePlatform } from "@lando/container-runtime/image-ensure";
import { observeWithinLimit } from "@lando/container-runtime/quiet-volume";
import {
  type ServiceDataMigration,
  type ServicePlan,
  compareDataSeries,
  imageReferenceWithVersion,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import type { ArtifactPullPolicy } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import type { DataUpgrade } from "./data-version-types.ts";

export interface OldImageRequest {
  readonly provider: PreparedRuntimeProvider;
  readonly upgrade: DataUpgrade & { readonly migration: ServiceDataMigration };
  /** The version of the data, which the old server must have. */
  readonly version: string;
  readonly desired: ServicePlan;
  readonly announce: (body: string) => Effect.Effect<void>;
}

/** Engines name an image either way, but only one with its algorithm reads as an id everywhere. */
const imageIdReference = (id: string) => (id.startsWith("sha256:") ? id : `sha256:${id}`);

/**
 * The images that may run the server the data belongs to, the ones the app itself used first. An id is
 * only ever looked up locally, and so is an image Lando built.
 */
const candidates = Effect.fnUntraced(function* ({ provider, upgrade, version, desired }: OldImageRequest) {
  const { appliedPlan, service, migration } = upgrade;
  const found: { readonly ref: string; readonly policy: ArtifactPullPolicy }[] = [];
  const add = (ref: string | undefined, policy: ArtifactPullPolicy) => {
    if (ref !== undefined && !found.some((other) => other.ref === ref)) found.push({ ref, policy });
  };
  const applied = appliedPlan?.services[service];
  if (appliedPlan !== undefined) {
    const container = yield* observeWithinLimit(
      provider.inspect({ app: appliedPlan.id, service, plan: appliedPlan }),
      { providerId: provider.id, what: "the database container" },
    ).pipe(Effect.option);
    const id = container._tag === "Some" ? container.value.imageIdentity : undefined;
    if (id) add(imageIdReference(id), "never");
  }
  const recorded = applied?.dataVersion?.series?.imageId;
  if (recorded !== undefined) add(imageIdReference(recorded), "never");
  if (applied?.artifact?.kind === "ref")
    add(applied.artifact.ref, applied.artifact.origin === "build" ? "never" : "missing");
  if (desired.artifact?.kind === "ref" && desired.artifact.origin !== "build")
    add(imageReferenceWithVersion(desired.artifact.ref, version), "missing");
  if (migration.image !== undefined) add(`${migration.image}:${version}`, "missing");
  return found;
});

export interface OldImage {
  readonly ref: string;
  readonly version: string;
}

/** Finds and downloads an image with the old server, or says which ones it tried. */
export const acquireOldImage = Effect.fn("AppActivation.acquireOldImage")(function* (
  request: OldImageRequest,
): Effect.fn.Return<Result.Result<OldImage, readonly string[]>> {
  const { provider, version, desired, announce } = request;
  const contract = desired.dataVersion;
  const series = contract?.series;
  const tried: string[] = [];
  if (contract === undefined || series?.imageVersion === undefined || !provider.capabilities.artifactPull)
    return Result.fail(tried);
  const platform = serviceImagePlatform(desired);
  for (const { ref, policy } of yield* candidates(request)) {
    const spec = {
      ref,
      readEnv: [series.imageVersion.env],
      ...(platform === undefined ? {} : { platform }),
    };
    let pulled = yield* provider.pullArtifact({ ...spec, policy: "never" }).pipe(Effect.option);
    if (pulled._tag === "None" && policy !== "never") {
      yield* announce(`Getting ${ref}, which reads the ${request.upgrade.label} ${version} data…`);
      pulled = yield* provider.pullArtifact({ ...spec, policy }).pipe(Effect.option);
    }
    const stated =
      pulled._tag === "None" ? undefined : stampDataVersionImage(contract, pulled.value).series?.image;
    // A tag can have moved since the data was written, so only the image's own version counts.
    if (stated !== undefined && compareDataSeries(stated, version, series.depth) === 0)
      return Result.succeed({ ref, version });
    tried.push(ref);
  }
  return Result.fail(tried);
});
