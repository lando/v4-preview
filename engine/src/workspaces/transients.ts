import { lstat, mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { writeAccessVerdict } from "@lando/paths/private-write";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { advisoryLockContended } from "@lando/state-store/lock-probe";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import {
  type StageDirectory,
  existingStageDirectory,
  makeStageClaims,
  prepareStageDirectory,
  stagePrefix,
} from "@lando/state-store/stage-claims";
import { Effect, type Scope } from "effect";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { isWorkspacePathId } from "./workspace-id.ts";

const kinds = ["run", "exec", "attach", "fetch", "preview"] as const;
type UseKind = (typeof kinds)[number];
type Counts = Partial<Record<UseKind, number>>;
const useClaims = makeStageClaims("workspace use marker", (prefix) => kinds.some((kind) => kind === prefix));
const bundleClaims = makeStageClaims("workspace bundle", (prefix) => prefix === "bundle");

const io = <A>(path: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new StateStoreError({
        operation: "workspace-transients",
        reason: cause instanceof PrivateFileAccessError ? "path" : "io",
        path,
        cause,
        remediation: "Check ownership and permissions on the private workspace directory.",
      }),
  });

const entries = (directory: StageDirectory) =>
  io(directory.path, async () => {
    await directory.assertCurrent();
    return readdir(directory.path, { withFileTypes: true });
  });

const inspect = (path: string) =>
  lstat(path).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  });

/** The bucket directory can predate the first use, with ordinary state-directory permissions. */
const workspaceRoot = (directory: string, create: boolean) =>
  io(directory, async () => {
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    const root = create ? await lstat(directory) : await inspect(directory);
    if (root === undefined) return false;
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (root.uid !== process.getuid?.() || !writeAccessVerdict(root.mode, [root.uid], root.gid).private))
    )
      throw new PrivateFileAccessError(directory);
    return true;
  });

const createFile = Effect.fnUntraced(function* (directory: StageDirectory, path: string) {
  const access = yield* PrivateFileAccessService;
  yield* io(path, async () => {
    await directory.assertCurrent();
    const file = await open(path, "wx", 0o600);
    try {
      await file.chmod(0o600);
      await access.enforce(path);
      await access.verify(path);
    } finally {
      await file.close();
    }
  }).pipe(Effect.uninterruptible);
  return path;
});

export const makeWorkspaceTransients = (directory: string) => {
  const uses = join(directory, "uses");
  const staging = join(directory, "staging");
  const usePath = (id: string) =>
    isWorkspacePathId(id)
      ? Effect.succeed(join(uses, id))
      : Effect.fail(
          new StateStoreError({
            operation: "workspace-transients",
            reason: "path",
            path: uses,
            remediation: "Use a workspace identifier that is a single safe path component.",
          }),
        );

  const mark = Effect.fn("Workspaces.mark")(function* (workspaceId: string, kind: UseKind) {
    const path = yield* usePath(workspaceId);
    const access = yield* PrivateFileAccessService;
    yield* workspaceRoot(directory, true);
    yield* io(uses, () => prepareStageDirectory(access, uses));
    const markers = yield* io(path, () => prepareStageDirectory(access, path));
    yield* createFile(markers, yield* useClaims.reserve(markers, kind));
  }, Effect.provide(PrivateFileAccessService.layer));

  const counts = Effect.fn("Workspaces.counts")(function* (workspaceId: string) {
    const totals: Counts = {};
    const path = yield* usePath(workspaceId);
    if (!(yield* workspaceRoot(directory, false))) return totals;
    const access = yield* PrivateFileAccessService;
    if (!(yield* io(uses, () => existingStageDirectory(access, uses)))) return totals;
    const markers = yield* io(path, () => existingStageDirectory(access, path));
    if (!markers) return totals;
    for (const entry of yield* entries(markers)) {
      if (!entry.isFile()) continue;
      const prefix = stagePrefix(entry.name);
      const kind = kinds.find((candidate) => candidate === prefix);
      if (kind === undefined) continue;
      const marker = join(path, entry.name);
      if (!(yield* advisoryLockContended(`${marker}${ADVISORY_LOCK_SUFFIX}`, "shared"))) continue;
      // The exclusive cleanup pass can hold a sentinel after the marker has gone.
      const present = yield* io(marker, () => inspect(marker));
      if (present?.isFile()) totals[kind] = (totals[kind] ?? 0) + 1;
    }
    return totals;
  }, Effect.provide(PrivateFileAccessService.layer));

  const stage: Effect.Effect<string, StateStoreError, Scope.Scope> = Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    yield* workspaceRoot(directory, true);
    const bundles = yield* io(staging, () => prepareStageDirectory(access, staging));
    return yield* createFile(bundles, yield* bundleClaims.reserve(bundles, "bundle"));
  }).pipe(Effect.provide(PrivateFileAccessService.layer));

  const sweep = Effect.gen(function* () {
    if (!(yield* workspaceRoot(directory, false))) return;
    const access = yield* PrivateFileAccessService;
    const sweepDirectory = (path: string, claims: typeof useClaims) =>
      io(path, () => existingStageDirectory(access, path)).pipe(
        Effect.flatMap((stage) => (stage ? claims.sweep(stage) : Effect.void)),
      );
    const sweepUses = Effect.gen(function* () {
      const root = yield* io(uses, () => existingStageDirectory(access, uses));
      if (!root) return;
      yield* runAllAndMergeFailures(
        (yield* entries(root))
          .filter((entry) => entry.isDirectory() && isWorkspacePathId(entry.name))
          .map((entry) => sweepDirectory(join(uses, entry.name), useClaims)),
      );
    });
    yield* runAllAndMergeFailures([sweepDirectory(staging, bundleClaims), sweepUses]);
  }).pipe(Effect.provide(PrivateFileAccessService.layer));

  return { mark, counts, stage, sweep };
};
