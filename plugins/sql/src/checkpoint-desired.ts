import { dispatchesArtifactBuild, matchesArtifactSource } from "@lando/container-runtime/artifact-input";
import { imageLookup, isProducedArtifact, serviceImagePlatform } from "@lando/container-runtime/image-ensure";
import { sameImageId } from "@lando/container-runtime/image-pull";
import type { SnapshotParticipantRestore } from "@lando/sdk/plugins";
import { compareDataSeries, sameImageReference, stampDataVersionImage } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect } from "effect";
import { type SqlCheckpointMember, checkpointMember } from "./checkpoint-target.ts";
import { recoveryUnavailable } from "./runtime-observation.ts";
import { requireExclusiveRestoreVolume } from "./volume-target.ts";

/** The desired plan can veto the restore, never redirect it. */
export const desiredCheckpointServer = Effect.fn("Sql.desiredCheckpointServer")(function* (
  { plan, desiredPlan, service, store }: SnapshotParticipantRestore,
  applied: SqlCheckpointMember,
  containerImage: string | undefined,
) {
  const selected = desiredPlan?.services[service];
  const previous = plan.services[service];
  const volume = desiredPlan?.stores.find(({ name }) => name === store);
  const changed = recoveryUnavailable(
    service,
    "The Landofile no longer selects the applied database and its data volume.",
    "Check the service and its storage, apply the intended configuration with `lando start`, then retry.",
  );
  if (
    desiredPlan === undefined ||
    selected?.artifact === undefined ||
    previous === undefined ||
    selected.provider !== previous.provider ||
    volume?.kind !== "data" ||
    volume.scope !== plan.stores.find(({ name }) => name === store)?.scope
  )
    return yield* changed;
  const member = yield* checkpointMember({ plan: desiredPlan, service, store });
  if (
    member.kind !== "sql" ||
    member.target.family !== applied.target.family ||
    member.mount.target !== applied.mount.target
  )
    return yield* changed;
  yield* requireExclusiveRestoreVolume(member.sqlPlan, member.plannedService, member.mount);
  const { artifact, dataVersion } = selected;
  const built = dispatchesArtifactBuild(selected);
  const reference = built ? previous.artifact : artifact;
  if (reference?.kind !== "ref" || (built && !isProducedArtifact(previous))) return yield* changed;
  if (
    built &&
    (serviceImagePlatform(selected) !== serviceImagePlatform(previous) ||
      !(yield* matchesArtifactSource(previous, selected)))
  )
    return yield* recoveryUnavailable(
      service,
      "The applied image does not prove the database build selected by the Landofile.",
      "Check the image, build context and build steps, then apply the intended configuration with `lando start` before retrying.",
    );
  // An authored Dockerfile has no selected registry image. Use the series its build last ran with.
  const last = previous.dataVersion?.series;
  if (artifact.kind === "build" && last?.image !== undefined && dataVersion?.series !== undefined) {
    return {
      contract: { ...dataVersion, series: { ...dataVersion.series, image: last.image } },
      imageId: last.imageId,
      ref: undefined,
    };
  }
  const provider = yield* RuntimeProvider;
  const image = yield* provider.findArtifact(imageLookup(selected, reference.ref));
  const lastImage = last?.imageId ?? containerImage;
  if (
    image === undefined ||
    image.providerId !== plan.provider ||
    !sameImageReference(image.ref, reference.ref) ||
    (built &&
      (lastImage === undefined || image.imageId === undefined || !sameImageId(lastImage, image.imageId)))
  )
    return yield* recoveryUnavailable(
      service,
      "The selected database image could not be verified locally.",
      "Check the selected image and its version, then apply the intended configuration with `lando start` before retrying.",
    );
  const contract = dataVersion === undefined ? undefined : stampDataVersionImage(dataVersion, image);
  // Image steps run on the selected base. Its id is never the server's, but a local tag can
  // now name an incompatible series even when the authored inputs have not changed.
  if (built && artifact.kind === "ref" && contract?.series !== undefined) {
    const base = yield* provider.findArtifact(imageLookup(selected, artifact.ref));
    if (base !== undefined) {
      if (base.providerId !== plan.provider || !sameImageReference(base.ref, artifact.ref))
        return yield* changed;
      const series = stampDataVersionImage(contract, base).series?.image;
      if (
        series !== undefined &&
        (contract.series.image === undefined ||
          compareDataSeries(series, contract.series.image, contract.series.depth) !== 0)
      )
        return yield* recoveryUnavailable(
          service,
          "The selected base image and the applied database build do not prove the same data series.",
          "Check the selected database version, then apply the intended configuration before retrying.",
        );
    }
  }
  return {
    contract,
    imageId: image.imageId,
    ref: artifact.kind === "ref" ? artifact.ref : undefined,
  };
});
