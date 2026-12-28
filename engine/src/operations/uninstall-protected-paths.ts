import { lstat, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import type { HostUninstallInput } from "@lando/sdk/plugins";
import { Effect, Exit, Schema } from "effect";
import type { HostMaintenanceRegistryShape } from "../runtime/host-maintenance.ts";

export class UninstallProtectedPathError extends Schema.TaggedError<UninstallProtectedPathError>()(
  "UninstallProtectedPathError",
  { message: Schema.String, remediation: Schema.String },
) {}

const unresolved = (message: string, remediation: string) =>
  new UninstallProtectedPathError({
    message: `Lando could not prove that protected paths are outside the purge targets. ${message}`,
    remediation,
  });

const resolvePath = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw unresolved(`Could not resolve "${path}".`, `Make "${path}" accessible, then rerun uninstall.`);
  }
};

export interface ResolvedProtectedPath {
  readonly path: string;
  readonly canonical: string;
  /** An entry kept by name, even when it is a dangling symlink. */
  readonly literal?: true;
}

export type PurgeProtection =
  | { readonly _tag: "open"; readonly holes: readonly ResolvedProtectedPath[] }
  | { readonly _tag: "blocked"; readonly error: UninstallProtectedPathError };

/** Declared protected paths whose real path overlaps `canonical`, in either direction. */
export const overlappingHoles = (
  canonical: string,
  holes: readonly ResolvedProtectedPath[],
): readonly ResolvedProtectedPath[] =>
  holes.filter((hole) => isPathWithin(canonical, hole.canonical) || isPathWithin(hole.canonical, canonical));

export const keptDetail = (paths: readonly string[]): string =>
  `Kept ${paths.map((path) => `"${path}"`).join(", ")}. Uninstall left these protected paths in place.`;

/**
 * Deletes `target` except protected real paths. A symlink is removed or kept as a symlink and is
 * never followed. Returns the declared protected paths that were kept.
 */
export const removeExcept = async (
  target: string,
  holes: readonly ResolvedProtectedPath[],
): Promise<readonly string[]> => {
  const stats = await lstat(target).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw unresolved(`Could not resolve "${target}".`, `Make "${target}" accessible, then rerun uninstall.`);
  });
  if (stats === undefined) return [];
  const exact = holes.find((hole) => hole.literal === true && hole.path === target);
  if (exact !== undefined) return [exact.path];
  if (stats.isSymbolicLink()) {
    const canonical = await resolvePath(target);
    if (canonical === undefined) {
      await unlink(target);
      return [];
    }
    const hit = overlappingHoles(canonical, holes)[0];
    if (hit !== undefined) return [hit.path];
    await unlink(target);
    return [];
  }
  const canonical = await resolvePath(target);
  if (canonical === undefined) return [];
  const covering = holes.find((hole) => isPathWithin(hole.canonical, canonical));
  if (covering !== undefined) return [covering.path];
  // A symlink child can point at a hole outside this directory. `rm -rf` would unlink that
  // alias without resolving it, and the next protection read would then treat the hole as absent.
  if (
    !stats.isDirectory() ||
    holes.every((hole) => hole.literal === true && !isPathWithin(canonical, hole.canonical))
  ) {
    await rm(target, { recursive: true, force: true });
    return [];
  }
  const retained: string[] = [];
  for (const name of await readdir(target)) {
    retained.push(...(await removeExcept(join(target, name), holes)));
  }
  if (retained.length === 0) await rmdir(target);
  return [...new Set(retained)];
};

/** Prove a purge tree can be resolved. Does not delete. An unresolvable child must fail before the CLI is retired. */
export const assertPurgeTreeResolvable = async (target: string): Promise<void> => {
  const stats = await lstat(target).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw unresolved(`Could not resolve "${target}".`, `Make "${target}" accessible, then rerun uninstall.`);
  });
  if (stats === undefined) return;
  await resolvePath(target);
  if (!stats.isDirectory() || stats.isSymbolicLink()) return;
  for (const name of await readdir(target)) {
    await assertPurgeTreeResolvable(join(target, name));
  }
};

export const makePurgePathGuard = (
  registry: HostMaintenanceRegistryShape | undefined,
  input: HostUninstallInput,
  gitProtection?: { readonly path: string; readonly kind: "file" | "unknown" },
) => {
  const sources = (registry?.maintainers ?? []).flatMap((maintainer) => {
    const read = maintainer.uninstall?.protectedPaths;
    return read === undefined
      ? []
      : [
          {
            id: maintainer.id,
            read,
            input: {
              ...input,
              receipts: input.receipts.filter(({ owner }) => owner === maintainer.pluginId),
            },
          },
        ];
  });
  if (sources.length === 0 && gitProtection === undefined) return undefined;

  return async (): Promise<PurgeProtection> => {
    try {
      const holes: ResolvedProtectedPath[] = [];
      if (gitProtection !== undefined) {
        const canonical = await resolvePath(gitProtection.path);
        if (canonical !== undefined) {
          if (gitProtection.kind === "unknown") {
            const data = await resolvePath(input.userDataRoot);
            if (data !== undefined && isPathWithin(canonical, data)) {
              throw unresolved(
                "Git's global ignore file is unknown and Lando configuration and data share a directory.",
                "Make Git available and fix its global ignore configuration, then rerun uninstall.",
              );
            }
          }
          holes.push({ path: gitProtection.path, canonical });
        }
      }
      for (const source of sources) {
        const result = await Effect.runPromiseExit(Effect.suspend(() => source.read(source.input)));
        if (Exit.isFailure(result)) {
          throw unresolved(
            `Host maintainer "${source.id}" could not resolve its protected paths.`,
            "Fix the host maintainer's path resolution, then rerun uninstall.",
          );
        }
        switch (result.value._tag) {
          case "unresolved":
            throw unresolved(result.value.message, result.value.remediation);
          case "paths":
            for (const path of result.value.paths) {
              const canonical = await resolvePath(path);
              if (canonical !== undefined) holes.push({ path, canonical });
            }
            break;
          default: {
            const exhaustive: never = result.value;
            return exhaustive;
          }
        }
      }
      return { _tag: "open", holes };
    } catch (cause) {
      if (!(cause instanceof UninstallProtectedPathError)) throw cause;
      return { _tag: "blocked", error: cause };
    }
  };
};
