import type { PlannedServiceDraft } from "./service-types.ts";

/** Only the reserved empty image and Google's distroless repositories prove there is no shell. */
export const imageLacksInstallShell = (image: string | undefined): boolean => {
  if (image === undefined || image.length === 0) return false;
  const reference = image.toLowerCase().split("@")[0] ?? image.toLowerCase();
  const lastSlash = reference.lastIndexOf("/");
  const repositoryPath = lastSlash === -1 ? reference : reference.slice(lastSlash + 1);
  const tagSeparator = repositoryPath.indexOf(":");
  const repository = tagSeparator === -1 ? repositoryPath : repositoryPath.slice(0, tagSeparator);
  if (lastSlash === -1) return repository === "scratch";
  return reference.slice(0, lastSlash) === "gcr.io/distroless" && repository.length > 0;
};

export const parentImage = (draft: PlannedServiceDraft["draft"]): string | undefined => {
  // A feature may have replaced the authored image.
  const artifact = draft.artifact;
  if (artifact !== undefined && "kind" in artifact && artifact.kind === "ref") return artifact.ref;
  const image = draft.normalizedConfig.image;
  if (typeof image === "string" && image.length > 0) return image;
  return undefined;
};
