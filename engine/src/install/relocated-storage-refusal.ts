import { join } from "node:path";
import {
  type ManagedEntryPlacement,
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

type StorageLocation = {
  readonly runtimeDir: string;
  readonly userDataRoot: string;
};

type LocalEntry = Exclude<ManagedEntryPlacement, { readonly kind: "symlink" }>;
type LocalStoragePlacement = { readonly runtime: LocalEntry; readonly storage: LocalEntry };

const relocatedStorageError = (
  input: StorageLocation,
  entry: "runtime" | "storage",
  { link, target }: Extract<ManagedEntryPlacement, { readonly kind: "symlink" }>,
): UninstallRelocatedStorageError => {
  const place = entry === "runtime" ? input.runtimeDir : join(input.runtimeDir, "storage");
  const subject = entry === "runtime" ? "runtime directory" : "runtime storage";
  return new UninstallRelocatedStorageError({
    message: `Lando's ${subject} at ${link} is a symbolic link${target === undefined ? "" : ` to ${target}`}; Lando does not purge through links.`,
    remediation: `Back up what you need, then move the storage back to a real directory at ${place} or delete the link target yourself; run \`lando uninstall --purge --dry-run\` to review, then rerun \`lando uninstall --purge --yes\`.`,
    entry,
    link,
    ...(target === undefined ? {} : { target }),
    dataRoot: input.userDataRoot,
  });
};

export const inspectUninstallStorage = async (
  input: StorageLocation,
): Promise<LocalStoragePlacement | UninstallRelocatedStorageError> => {
  const { runtime, storage } = await managedStoragePlacement(input);
  if (runtime.kind === "symlink") return relocatedStorageError(input, "runtime", runtime);
  if (storage.kind === "symlink") return relocatedStorageError(input, "storage", storage);
  return { runtime, storage };
};

export const refuseRelocatedManagedStorage = Effect.fn("Uninstall.refuseRelocatedStorage")(function* (
  paths: LandoPaths,
) {
  const placement = yield* Effect.promise(() =>
    inspectUninstallStorage({ runtimeDir: paths.runtimeDir, userDataRoot: paths.roots.userDataRoot }),
  );
  if (placement instanceof UninstallRelocatedStorageError) return yield* Effect.fail(placement);
});

export const assertManagedStorageDirectories = async (input: StorageLocation): Promise<void> => {
  const placement = await inspectUninstallStorage(input);
  if (placement instanceof UninstallRelocatedStorageError) throw placement;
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
