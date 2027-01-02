import { dirname } from "node:path";
import { findLandofilePath } from "@lando/landofile/discovery";
import { presentLandofileLayers } from "@lando/landofile/layers";
import type { LandofileProvenance } from "@lando/landofile/provenance";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { CacheError } from "@lando/sdk/errors";
import type { LandofileShape } from "@lando/sdk/schema";
import type { LandoRoots } from "@lando/sdk/services";
import { isGitSource } from "@lando/source-acquisition/locator";
import { Effect } from "effect";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { readAppDataIdentity } from "../planner/data-identity.ts";
import { LocalIncludeEscape, readAppCommandCacheSource } from "./command-index-source.ts";

export const localIncludePathsForLandofile = (
  landofile: LandofileShape,
  provenance: LandofileProvenance | undefined,
): readonly string[] => {
  const remembered = provenance?.localIncludePaths ?? [];
  if (remembered.length > 0) return remembered;
  return (landofile.includes ?? [])
    .map((entry) => (typeof entry === "string" ? entry : entry.source))
    .filter((source) => !source.startsWith("npm:") && !isGitSource(source));
};

export const resolveAppCommandCacheSource = Effect.fnUntraced(function* (cwd?: string, roots?: LandoRoots) {
  const filePath = yield* findLandofilePath(cwd);
  if (filePath === undefined) return undefined;
  const appRoot = dirname(filePath);
  const { recordedDataName } = yield* readCommandAppIdentity(appRoot, roots);
  const layers = yield* presentLandofileLayers(appRoot);
  return yield* Effect.tryPromise({
    try: () => readAppCommandCacheSource(filePath, layers, recordedDataName),
    catch: (cause) =>
      new CacheError({
        message: "Failed to read app-command sources.",
        key: "app-command",
        cause,
        remediation: "Ensure the app's Landofile layers and any .lando.lock.yml file exist and are readable.",
      }),
  });
});

export const readCommandAppIdentity = Effect.fnUntraced(function* (root: string, roots?: LandoRoots) {
  return yield* resolveAppIdentity(root).pipe(
    Effect.flatMap((identity) =>
      readAppDataIdentity(identity, roots).pipe(
        Effect.map((record) => ({ identity, recordedDataName: record?.name ?? null })),
      ),
    ),
    mapFailures(
      (cause) =>
        new CacheError({
          key: "app-command",
          message: "Could not read the folder's data identity for tooling compilation.",
          remediation: causeRemediation(cause) ?? "Check the data identity record's permissions and retry.",
          cause,
        }),
    ),
  );
});

export const commandIndexCacheError = (cause: unknown, fallback: CacheError): CacheError => {
  if (cause instanceof CacheError) return cause;
  if (cause instanceof LocalIncludeEscape)
    return new CacheError({
      message: cause.message,
      key: "app-command",
      path: cause.path,
      remediation: "Update the local include path or symlink so its target stays inside the app root.",
    });
  return fallback;
};
