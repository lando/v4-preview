import { join } from "node:path";
import {
  type ManagedEntryPlacement,
  type ManagedStoragePlacement,
  managedStoragePlacement,
} from "@lando/container-runtime/podman/managed-storage-placement";
import type { LandoPaths } from "@lando/paths";
import { Effect, Schema } from "effect";
import { uninstallCleanupFailure } from "./uninstall-cleanup-error.ts";

export class UninstallRelocatedStorageError extends Schema.TaggedError<UninstallRelocatedStorageError>()(
  "UninstallRelocatedStorageError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
    entry: Schema.Literals(["runtime", "storage"]),
    link: Schema.String,
    target: Schema.optionalKey(Schema.String),
    dataRoot: Schema.String,
  },
) {}

const relocatedStorageError = (input: {
  readonly entry: "runtime" | "storage";
  readonly link: string;
  readonly target?: string;
  readonly dataRoot: string;
  readonly runtimeDir: string;
}): UninstallRelocatedStorageError => {
  const place = input.entry === "runtime" ? input.runtimeDir : join(input.runtimeDir, "storage");
  const subject = input.entry === "runtime" ? "runtime directory" : "runtime storage";
  const target = input.target === undefined ? "" : ` to ${input.target}`;
  return new UninstallRelocatedStorageError({
    message: `Lando's ${subject} at ${input.link} is a symbolic link${target}; Lando does not purge through links.`,
    remediation: `Back up what you need, then move the storage back to a real directory at ${place} or delete the link target yourself; run \`lando uninstall --purge --dry-run\` to review, then rerun \`lando uninstall --purge --yes\`.`,
    entry: input.entry,
    link: input.link,
    ...(input.target === undefined ? {} : { target: input.target }),
    dataRoot: input.dataRoot,
  });
};

export const relocatedStorageErrorForPlacement = (input: {
  readonly runtimeDir: string;
  readonly userDataRoot: string;
  readonly placement: ManagedStoragePlacement;
}): UninstallRelocatedStorageError | undefined => {
  const entries: ReadonlyArray<readonly ["runtime" | "storage", ManagedEntryPlacement]> = [
    ["runtime", input.placement.runtime],
    ["storage", input.placement.storage],
  ];
  for (const [entry, value] of entries) {
    if (value.kind === "symlink") {
      return relocatedStorageError({
        entry,
        link: value.link,
        ...(value.target === undefined ? {} : { target: value.target }),
        dataRoot: input.userDataRoot,
        runtimeDir: input.runtimeDir,
      });
    }
  }
  return undefined;
};

export const relocatedManagedStorageError = async (
  paths: LandoPaths,
): Promise<UninstallRelocatedStorageError | undefined> => {
  const placement = await managedStoragePlacement({ runtimeDir: paths.runtimeDir });
  return relocatedStorageErrorForPlacement({
    runtimeDir: paths.runtimeDir,
    userDataRoot: paths.roots.userDataRoot,
    placement,
  });
};

export const refuseRelocatedManagedStorage = Effect.fn("Uninstall.refuseRelocatedStorage")(function* (
  paths: LandoPaths,
) {
  const error = yield* Effect.promise(() => relocatedManagedStorageError(paths));
  if (error !== undefined) return yield* Effect.fail(error);
});

/** Re-check placement with `lstat`: both entries must still be real directories. */
export const assertManagedStorageDirectories = async (input: {
  readonly runtimeDir: string;
  readonly userDataRoot: string;
}): Promise<void> => {
  const placement = await managedStoragePlacement({ runtimeDir: input.runtimeDir });
  const linked = relocatedStorageErrorForPlacement({ ...input, placement });
  if (linked !== undefined) throw linked;
  if (placement.runtime.kind !== "directory") {
    throw uninstallCleanupFailure(
      `Cannot inspect managed runtime directory ${input.runtimeDir}; preserve storage and state.`,
      placement.runtime.kind === "unresolved" ? placement.runtime.cause : undefined,
    );
  }
  if (placement.storage.kind !== "directory") {
    throw uninstallCleanupFailure(
      "Cannot inspect managed runtime storage; preserve storage and state.",
      placement.storage.kind === "unresolved" ? placement.storage.cause : undefined,
    );
  }
};

export const relocatedStorageRefusalDetail = (error: UninstallRelocatedStorageError): string =>
  `${error.message} ${error.remediation}`;
