import { lstat } from "node:fs/promises";
import { sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { hostPathIsAbsolute, resolveInvocationDirectory } from "@lando/paths/host-directory";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import type { ExecutionSessionOptions } from "@lando/sdk/execution";
import { Effect } from "effect";

const workspaceDenied = () =>
  new ExecutionPolicyError({
    message: "The execution workspace is unavailable or outside the permitted source roots.",
    remediation: "Choose an existing absolute workspace directory under an explicitly granted source root.",
  });

const sourceDenied = () =>
  new ExecutionPolicyError({
    message: "The execution source is unavailable or outside the permitted source roots.",
    remediation: "Choose an existing absolute directory under an explicitly granted source root.",
  });

const mountDenied = () =>
  new ExecutionPolicyError({
    message: "The absolute mount source is unavailable or is not permitted by execution policy.",
    remediation:
      "Choose an existing absolute directory under an explicitly granted mount root and allow absolute mounts.",
  });

interface PinnedDirectory {
  readonly path: string;
  readonly canonical: string;
  readonly device: bigint;
  readonly inode: bigint;
}

const inspectDirectory = (path: string): Effect.Effect<PinnedDirectory | undefined> =>
  Effect.tryPromise({
    try: async () => {
      if (!hostPathIsAbsolute(path)) return;
      const canonical = await resolveInvocationDirectory(path);
      const info = await lstat(canonical, { bigint: true });
      if (info.isDirectory()) return { path, canonical, device: info.dev, inode: info.ino };
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));

const pinGrants = (paths: readonly string[]) =>
  Effect.forEach(paths, inspectDirectory).pipe(
    Effect.map((directories) => directories.filter((directory) => directory !== undefined)),
  );

const contains = (root: PinnedDirectory, candidate: PinnedDirectory) => {
  if (!isPathWithin(root.path, candidate.path)) return false;
  // Windows lexical containment folds case even on a case-sensitive directory.
  const prefix = root.canonical.endsWith(sep) ? root.canonical : root.canonical + sep;
  return candidate.canonical === root.canonical || candidate.canonical.startsWith(prefix);
};

const sameDirectory = (pinned: PinnedDirectory, observed: PinnedDirectory | undefined) =>
  observed !== undefined &&
  pinned.canonical === observed.canonical &&
  pinned.device === observed.device &&
  pinned.inode === observed.inode;

const stillPinned = Effect.fnUntraced(function* (pinned: PinnedDirectory) {
  if (!sameDirectory(pinned, yield* inspectDirectory(pinned.path))) return false;
  return pinned.path === pinned.canonical || sameDirectory(pinned, yield* inspectDirectory(pinned.canonical));
});

const authorizeDirectory = Effect.fnUntraced(function* (
  path: string,
  grants: readonly PinnedDirectory[],
  denied: () => ExecutionPolicyError,
) {
  if (!hostPathIsAbsolute(path) || !grants.some((grant) => isPathWithin(grant.path, path))) {
    return yield* denied();
  }
  const candidate = yield* inspectDirectory(path);
  if (candidate !== undefined) {
    for (const grant of grants) {
      if (!contains(grant, candidate) || !(yield* stillPinned(grant))) continue;
      if (!(yield* stillPinned(candidate))) return yield* denied();
      return candidate.canonical;
    }
  }
  return yield* denied();
});

/** Capture and pin explicit directory grants before an execution owner accepts work. */
export const pinExecutionRoots = (options: typeof ExecutionSessionOptions.Type) => {
  const { workspaceRoot } = options;
  const sourceRoots = [...options.policy.sourceRoots];
  const mountRoots = [...options.policy.mountRoots];
  const { allowAbsoluteMounts } = options.policy;
  return Effect.gen(function* () {
    if (
      !hostPathIsAbsolute(workspaceRoot) ||
      !sourceRoots.some((root) => hostPathIsAbsolute(root) && isPathWithin(root, workspaceRoot))
    )
      return yield* workspaceDenied();
    const workspace = yield* inspectDirectory(workspaceRoot);
    if (workspace === undefined) return yield* workspaceDenied();
    const sources = yield* pinGrants(sourceRoots);
    const workspaceGrant = sources.find((grant) => contains(grant, workspace));
    if (workspaceGrant === undefined) return yield* workspaceDenied();
    const mounts = allowAbsoluteMounts ? yield* pinGrants(mountRoots) : [];

    return {
      workspace: workspace.canonical,
      revalidate: Effect.gen(function* () {
        if (!(yield* stillPinned(workspaceGrant)) || !(yield* stillPinned(workspace))) {
          return yield* workspaceDenied();
        }
      }),
      sourceDirectory: (path: string) => authorizeDirectory(path, sources, sourceDenied),
      absoluteMountDirectory: (path: string) =>
        allowAbsoluteMounts ? authorizeDirectory(path, mounts, mountDenied) : Effect.fail(mountDenied()),
    };
  });
};
