import { VolumeOperationError } from "@lando/sdk/errors";
import type { VolumeMountPlan, VolumeRootInitialization } from "@lando/sdk/schema";
import type { EphemeralRunSpec, ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { StagedArchive } from "./staged-archive.ts";
import { VOLUME_ARCHIVE_MOUNT, volumeStagingDirectory } from "./volume-archive.ts";
import { VOLUME_INSTALLING_PREFIX, isReservedVolumeEntry } from "./volume-archive-reserved.ts";

export type SeedMountParents = {
  readonly target: string;
  readonly paths: readonly string[];
  readonly usernsMode: string | undefined;
};

export type SeedRoots = {
  readonly wholeVolumes: ReadonlySet<string>;
  /** Filled by the winning user claims during root initialization, then read only during seed. */
  readonly parents: Map<string, SeedMountParents>;
};

export const userRootTarget = (
  seed: SeedRoots | undefined,
  { store, target: path }: Pick<VolumeMountPlan, "store" | "target">,
  user: string,
  usernsMode: string | undefined,
  init: Extract<VolumeRootInitialization, { owner: "user" }>,
) => {
  const root = { path, user, mode: init.mode.toString(8).padStart(4, "0") };
  const paths = init.mountParents;
  if (seed?.wholeVolumes.has(store)) {
    if (paths?.length) seed.parents.set(store, { target: path, paths, usernsMode });
    // An existing child is evidence against admission, not a tree we own.
    return { ...root, recursive: false };
  }
  return { ...root, recursive: true, ...(paths?.length ? { mountParents: paths } : {}) };
};

// The same pinned Bun image and descriptor-relative traversal as the volume witness.
// The empty, initialized root supplies the resolved image user's ids in its own namespace.
// Only newly created directories in this transaction's staging receive those ids and mode.
const source = `
const fs = require("node:fs");
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
const { stage, marker, paths } = JSON.parse(process.argv[1]);
const directory = (path) => fs.openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
const child = (fd, name) => "/proc/self/fd/" + fd + "/" + name;
try {
  const root = directory("${VOLUME_ARCHIVE_MOUNT}");
  const { uid, gid, mode, dev } = fs.fstatSync(root);
  const open = (path) => {
    const fd = directory(path);
    if (fs.fstatSync(fd).dev !== dev) throw new Error("Different filesystem");
    return fd;
  };
  const staging = open(child(root, stage));
  fs.closeSync(open(child(staging, marker)));
  for (const parts of paths) {
    let parent = staging;
    for (const part of parts) {
      const path = child(parent, part);
      let created = false;
      try { fs.mkdirSync(path, 0o700); created = true; }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      const next = open(path);
      if (created) {
        fs.fchownSync(next, uid, gid);
        fs.fchmodSync(next, (mode & 0o777) | 0o700);
      }
      if (parent !== staging) fs.closeSync(parent);
      parent = next;
    }
    fs.closeSync(parent);
  }
  fs.closeSync(staging);
  fs.closeSync(root);
} catch { process.exitCode = 1; }
`;

export const prepareSeedMountParents = Effect.fnUntraced(function* (
  providerId: string,
  staged: StagedArchive,
  run: (spec: Omit<EphemeralRunSpec, "image">) => Effect.Effect<{ readonly exitCode: number }, ProviderError>,
) {
  const work = staged.parents;
  if (work === undefined) return;
  const refused = new VolumeOperationError({
    providerId,
    operation: staged.operation,
    store: staged.store,
    message: "Lando could not safely prepare nested mount directories in the staged seed.",
    remediation:
      "Check that each nested mount parent is a real directory in the snapshot, then retry with a fresh worktree.",
    details: { phase: "extract" },
  });
  const prefix = `${work.target}/`;
  const paths: string[][] = [];
  for (const path of work.paths) {
    const parts = path.slice(prefix.length).split("/");
    if (
      !path.startsWith(prefix) ||
      isReservedVolumeEntry(parts[0] ?? "") ||
      parts.some((part) => part === "" || part === "." || part === ".." || part.includes("\0"))
    )
      return yield* refused;
    paths.push(parts);
  }
  const input = {
    stage: volumeStagingDirectory(staged.stagingId),
    marker: `${VOLUME_INSTALLING_PREFIX}${staged.stagingId}`,
    paths,
  };
  const result = yield* run({
    command: ["bun", "-e", source, JSON.stringify(input)],
    user: "0:0",
    ...(work.usernsMode === undefined ? {} : { usernsMode: work.usernsMode }),
    mounts: [staged.mount],
    remove: true,
  });
  if (result.exitCode !== 0) return yield* refused;
});
