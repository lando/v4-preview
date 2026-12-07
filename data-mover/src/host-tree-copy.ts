import { lstatSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tryPromiseSettled } from "@lando/sdk/abortable-promise";
import type { DataTransferError } from "@lando/sdk/errors";
import { DataTransferProgressEvent } from "@lando/sdk/events";
import type { DataTransferResult } from "@lando/sdk/schema";
import { type Context, DateTime, Effect } from "effect";
import { makeFileCopier } from "./host-tree-copy-files.ts";
import type { HostTreeCopyFilter, HostTreeCopyGuard, HostTreeProjection } from "./host-tree-copy-guard.ts";
import {
  type CopyPaths,
  admitCopyRoots,
  copyPathError,
  hasPhysicalAncestor,
  locateCopyError,
  readSource,
} from "./host-tree-copy-paths.ts";
import { admitProjectionEntries, makeProjectionBudget } from "./host-tree-projection.ts";
import { makeProjectionDestination } from "./host-tree-projection-destination.ts";
import { makeHostTreeWalker } from "./host-tree-walk.ts";
import { hostReadError } from "./transfer-errors.ts";

export const hostSourceIsDirectory = (path: string): Effect.Effect<boolean, DataTransferError> =>
  Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) => hostReadError(path, cause, "stat-host"),
  }).pipe(Effect.map((info) => info.isDirectory()));

type HostTreeCopy = CopyPaths &
  HostTreeCopyFilter & {
    readonly overwrite: boolean;
    readonly projection?: HostTreeProjection | undefined;
  };

const project = async (
  input: {
    readonly projection: HostTreeProjection;
    readonly root: ReturnType<typeof admitCopyRoots>;
    readonly filter: HostTreeCopyFilter;
  },
  files: ReturnType<typeof makeFileCopier>,
  signal: AbortSignal,
) => {
  const { projection, root, filter } = input;
  const budget = makeProjectionBudget(root, projection.limits);
  const entries = admitProjectionEntries(root, projection.entries, budget);
  const managed = makeProjectionDestination(root, budget, signal);
  const visit = makeHostTreeWalker({ signal, files, managed });
  let bytes = await visit(
    root,
    { ...filter, kind: "ordinary", sourceRoot: root.source, merge: root.merge },
    {
      relativePath: "",
      checkParent: managed.checkRoot,
    },
  );
  for (const entry of entries) {
    signal.throwIfAborted();
    const coordinate = entry.destination;
    const paths = {
      source: "source" in entry ? entry.source : root.source,
      destination: join(root.destination, coordinate),
    };
    try {
      switch (entry.kind) {
        case "directory":
          managed.directory(coordinate);
          break;
        case "link":
          managed.deferLink({
            kind: "explicit",
            path: coordinate,
            target: entry.target,
            directory: entry.directory,
          });
          break;
        case "tree":
        case "file": {
          const checkSourcePath = () => {
            if (readSource(paths, () => realpathSync.native(paths.source)) !== paths.source) {
              throw copyPathError(paths, "A projected source must use its canonical physical path.");
            }
          };
          checkSourcePath();
          const info = readSource(paths, () => lstatSync(paths.source, { bigint: true }));
          if (
            hasPhysicalAncestor(dirname(paths.source), root.destinationInfo) ||
            (entry.kind === "tree" && info.isDirectory() && hasPhysicalAncestor(root.destination, info))
          ) {
            throw copyPathError(paths, "A projected source overlaps the destination tree.");
          }
          if (entry.kind === "file") {
            if (!info.isFile()) throw copyPathError(paths, "A projected file source must be a regular file.");
            const parent = managed.file(coordinate);
            bytes += await files.copyProjected({
              ...paths,
              sourceInfo: info,
              destinationDevice: parent.info.dev,
              check: () => {
                parent.check();
                checkSourcePath();
              },
              charge: (size) => budget.bytes(coordinate, size),
              record: (copied) => managed.recordFile(coordinate, copied),
            });
          } else {
            if (!info.isDirectory())
              throw copyPathError(paths, "A projected tree source must be a directory.");
            const { directory, checkParent } = managed.treeDirectory(coordinate, paths, info);
            bytes += await visit(
              directory,
              {
                kind: "projected",
                sourceRoot: paths.source,
                destinationPrefix: coordinate,
                excludeByName: entry.excludeByName,
                filter: entry.filter,
                budget,
                managed,
              },
              {
                relativePath: "",
                checkParent: () => {
                  checkParent();
                  checkSourcePath();
                },
              },
            );
          }
          break;
        }
        default:
          entry satisfies never;
      }
    } catch (cause) {
      throw locateCopyError(paths, cause);
    }
  }
  await managed.finish();
  return bytes;
};

export const copyHostTree = (input: HostTreeCopy): Effect.Effect<DataTransferResult, DataTransferError> =>
  tryPromiseSettled({
    try: async (signal) => {
      signal.throwIfAborted();
      const root = admitCopyRoots(input, input.overwrite, signal);
      const files = makeFileCopier();
      const sizeBytes =
        input.projection === undefined
          ? await makeHostTreeWalker({ signal, files })(
              root,
              { ...input, kind: "ordinary", sourceRoot: root.source, merge: root.merge },
              { relativePath: "" },
            )
          : await project({ root, projection: input.projection, filter: input }, files, signal);
      return { accelerated: files.accelerated, sizeBytes };
    },
    catch: (cause) => locateCopyError(input, cause),
  });

export const transferHostTree = Effect.fnUntraced(function* (
  input: {
    readonly source: string;
    readonly destination: string;
    readonly overwrite: boolean;
    readonly guard: Context.Service.Shape<typeof HostTreeCopyGuard>;
    readonly fromEndpoint: string;
    readonly toEndpoint: string;
  },
  publish: (event: DataTransferProgressEvent) => Effect.Effect<void>,
) {
  const { guard } = input;
  let projection: HostTreeProjection | undefined;
  if (guard !== undefined) {
    yield* guard.verify;
    if (guard.prepareProjection !== undefined) {
      projection = yield* guard.prepareProjection;
      yield* guard.verify;
      yield* projection.verify;
    }
  }
  const result = yield* copyHostTree({
    source: input.source,
    destination: input.destination,
    overwrite: input.overwrite,
    excludeByName: guard?.excludeByName,
    filter: guard?.filter,
    projection,
  });
  yield* publish(
    DataTransferProgressEvent.make({
      eventName: "data-transfer-progress",
      fromEndpoint: input.fromEndpoint,
      toEndpoint: input.toEndpoint,
      transferredBytes: result.sizeBytes ?? 0,
      timestamp: yield* DateTime.now,
    }),
  );
  if (guard !== undefined) yield* guard.verify;
  if (projection !== undefined) yield* projection.verify;
  return result;
});
