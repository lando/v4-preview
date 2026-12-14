import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { type BatchRequest, makeManagedFileBatches } from "@lando/managed-file/batch";
import { readVerifiedFile, resolveContainedPath } from "@lando/managed-file/publish";
import { makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import { isErrnoCode } from "@lando/sdk/errors";
import { acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Clock, Effect, Schema } from "effect";
import type { ExportEntry } from "./plugin-build-package";
import {
  type BuildStage,
  OutputPath,
  checkedPaths,
  fileError,
  io,
  privateDirectory,
  readOutput,
  readStage,
} from "./plugin-build-stage";

const stateDirName = ".lando-plugin-build";
const receiptPath = posix.join(stateDirName, "outputs.json");
const buildLock = (root: string) => join(root, ".lando-plugin-build.lck");
const Receipt = Schema.Struct({
  version: Schema.Literal(1),
  root: Schema.String,
  completedAt: Schema.Int,
  files: Schema.Array(
    Schema.Struct({ path: OutputPath, digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)) }),
  ),
});

const decodeReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(Receipt));
const receiptRecovery =
  "Leave dist/ and .lando-plugin-build/ intact. Restore a known-good receipt for this checkout and its outputs, or build in a separate clean checkout.";

const readReceipt = async (root: string, access: PrivateFileAccess) => {
  const path = join(root, receiptPath);
  await resolveContainedPath({
    root,
    relativePath: receiptPath,
    allowMissingParents: true,
    checkTargetRegular: true,
  });
  const entry = await lstat(path).catch((error: unknown) => {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    return undefined;
  });
  if (entry === undefined) {
    return {
      snapshot: { present: false as const },
      files: new Map<string, string>(),
      completedAt: undefined,
    };
  }
  if (
    !entry.isFile() ||
    entry.nlink !== 1 ||
    (process.platform !== "win32" && (entry.uid !== process.getuid?.() || (entry.mode & 0o077) !== 0))
  ) {
    throw fileError(path, "The plugin build receipt is not an owner-only regular file.");
  }
  await access.verify(path);
  const snapshot = await readVerifiedFile(path);
  if (!snapshot.present || String(entry.ino) !== snapshot.ino || String(entry.dev) !== snapshot.dev) {
    throw fileError(path, "The plugin build receipt changed while Lando was reading it.");
  }
  let receipt: typeof Receipt.Type;
  try {
    receipt = decodeReceipt(new TextDecoder("utf-8", { fatal: true }).decode(snapshot.bytes), {
      onExcessProperty: "error",
    });
  } catch {
    throw fileError(path, "The private plugin build receipt is malformed.", undefined, receiptRecovery);
  }
  if (receipt.root !== root) {
    throw fileError(
      path,
      "The plugin build receipt belongs to another directory.",
      undefined,
      receiptRecovery,
    );
  }
  checkedPaths(
    receipt.files.map(({ path }) => path),
    root,
  );
  return {
    snapshot,
    files: new Map(receipt.files.map(({ path, digest }) => [path, digest])),
    completedAt: receipt.completedAt,
  };
};

const planPublication = async (
  root: string,
  stage: Awaited<ReturnType<typeof readStage>>,
  access: PrivateFileAccess,
  completedAt: number,
): Promise<{ request: BatchRequest; outputs: readonly string[] }> => {
  const previous = await readReceipt(root, access);
  const operations: BatchRequest["operations"][number][] = [];
  const readConditions: NonNullable<BatchRequest["readConditions"]>[number][] = [];
  const files: (typeof Receipt.Type)["files"][number][] = [];
  const conflicts = new Set<string>();
  const outputs: string[] = [];
  for (const [name, artifact] of [...stage].sort(([left], [right]) => left.localeCompare(right))) {
    const path = posix.join("dist", name);
    const current = await readOutput(root, path);
    const owned = previous.files.get(name);
    if (!current.present) operations.push({ kind: "create", path, content: artifact.bytes });
    else if (current.digest === artifact.digest && (owned === undefined || owned === current.digest))
      readConditions.push({ path, expectedBefore: { present: true, digest: current.digest } });
    else if (owned === current.digest)
      operations.push({
        kind: "write",
        path,
        content: artifact.bytes,
        expectedBefore: { present: true, digest: owned },
      });
    else conflicts.add(path);
    files.push({ path: name, digest: artifact.digest });
    outputs.push(path);
  }
  const outputNames = new Set(files.map(({ path }) => path.toLowerCase()));
  for (const [name, priorDigest] of previous.files) {
    if (stage.has(name)) continue;
    const path = posix.join("dist", name);
    // A case-only rename is not a safe remove-and-create on all hosts.
    if (outputNames.has(name.toLowerCase())) {
      conflicts.add(path);
      continue;
    }
    const current = await readOutput(root, path);
    if (!current.present) continue;
    if (current.digest !== priorDigest) conflicts.add(path);
    else operations.push({ kind: "remove", path, expectedBefore: { present: true, digest: priorDigest } });
  }
  if (conflicts.size > 0) {
    throw fileError(
      "dist",
      `Lando cannot replace these unknown or edited plugin outputs: ${[...conflicts].join(", ")}.`,
      undefined,
      "Move the conflicting files aside and rerun the build. Lando does not remove unknown or edited artifacts.",
    );
  }
  const content = `${JSON.stringify({ version: 1, root, completedAt, files })}\n`;
  operations.push(
    previous.snapshot.present
      ? {
          kind: "write",
          path: receiptPath,
          content,
          secret: true,
          expectedBefore: { present: true, digest: previous.snapshot.digest },
        }
      : { kind: "create", path: receiptPath, content, mode: 0o600 },
  );
  return { request: { appRoot: root, operations, readConditions }, outputs };
};

const stateOptions = (root: string, privateFileAccess: PrivateFileAccess) => ({
  journalRoot: () => join(root, stateDirName),
  privateFileAccess,
});

const withPublicationLock = <A, E, R>(
  root: string,
  access: PrivateFileAccess,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    acquireAdvisoryLockAt(buildLock(root), "plugin build publication", {
      wait: "operation",
      resource: "plugin build outputs",
      privateFileAccess: access,
    }).pipe(Effect.andThen(body)),
  );

const inspectStateDirectory = async (root: string, access: PrivateFileAccess) => {
  try {
    await privateDirectory(join(root, stateDirName), access, false);
    return true;
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return false;
    throw cause;
  }
};

const unfinishedBuild = (root: string) =>
  fileError(
    join(root, "dist"),
    "The plugin has an unfinished build.",
    undefined,
    "If a build is running, wait for it to finish. Otherwise rerun `lando meta:plugin:build` to recover it.",
  );

const preflightPluginBuildReceipt = Effect.fnUntraced(function* (root: string) {
  const access = yield* PrivateFileAccessService;
  const found = yield* io(root, "Unable to inspect local plugin build state.", () =>
    inspectStateDirectory(root, access),
  );
  if (!found) return;

  const batches = makeManagedFileBatches(stateOptions(root, access));
  // An unfinished transaction may repair the receipt under the publication lock.
  if ((yield* batches.readJournal(root)) !== null) return;
  const read = io(root, "Unable to verify ownership of previous plugin outputs.", () =>
    readReceipt(root, access),
  );
  if ((yield* Effect.result(read))._tag === "Success") return;
  if ((yield* batches.readJournal(root)) !== null) return;
  // A concurrent commit may have replaced the receipt and already removed its journal.
  const settled = yield* Effect.result(read);
  if (settled._tag === "Failure" && (yield* batches.readJournal(root)) === null) {
    return yield* settled.failure;
  }
});

const assertNoPendingBuild = Effect.fnUntraced(function* (root: string, access: PrivateFileAccess) {
  const found = yield* io(root, "Unable to inspect local plugin build state.", () =>
    inspectStateDirectory(root, access),
  );
  if (!found) return;
  const pending = yield* makeManagedFileBatches(stateOptions(root, access)).pending(root);
  if (pending !== null) {
    return yield* unfinishedBuild(root);
  }
});

const assertPluginBuildSettled = (pluginRoot: string) =>
  Effect.gen(function* () {
    const root = yield* io(pluginRoot, "Unable to resolve the plugin directory.", () => realpath(pluginRoot));
    const access = yield* PrivateFileAccessService;
    yield* assertNoPendingBuild(root, access);
  }).pipe(Effect.provide(PrivateFileAccessService.layer));

const validateArtifact = async (root: string, access: PrivateFileAccess) => {
  const { files } = await readReceipt(root, access);
  if (!(await readOutput(root, "dist/package.json")).present) {
    throw fileError(
      join(root, "dist", "package.json"),
      "The plugin has no built package manifest.",
      undefined,
      "Run `lando meta:plugin:build` before publishing.",
    );
  }
  for (const [name, digest] of files) {
    const path = posix.join("dist", name);
    const output = await readOutput(root, path);
    if (!output.present || output.digest !== digest) {
      throw fileError(
        path,
        `The plugin output ${path} changed after the last build.`,
        undefined,
        "Wait for any running build to finish and retry. If you edited the file, move it aside before rebuilding.",
      );
    }
  }
};

const withPluginArtifact = <A, E, R>(
  pluginRoot: string,
  dryRun: boolean,
  read: (root: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const root = yield* io(pluginRoot, "Unable to resolve the plugin directory.", () => realpath(pluginRoot));
    const access = yield* PrivateFileAccessService;
    const validated = Effect.gen(function* () {
      yield* assertNoPendingBuild(root, access);
      yield* io(root, "Unable to validate the plugin build outputs.", () => validateArtifact(root, access));
      return yield* read(root);
    });
    if (dryRun) {
      // The native lock would create a persistent lock file on Windows. Dry-run inventory
      // is read-only, so it can retry against a new generation instead of opening the lock.
      return yield* makeSnapshotBoundary(stateOptions(root, access)).withConsistentRead(
        root,
        "read-only",
        () => validated,
      );
    }
    return yield* withPublicationLock(root, access, validated);
  }).pipe(Effect.provide(PrivateFileAccessService.layer));

const publishPluginBuild = Effect.fnUntraced(function* (
  root: string,
  stage: BuildStage,
  entrypoints: ReadonlyArray<ExportEntry>,
  recoverPending: boolean,
) {
  const access = yield* PrivateFileAccessService;
  const files = yield* io(stage.path, "Unable to inspect staged plugin outputs.", () =>
    readStage(stage, entrypoints),
  );
  const stateDirectory = join(root, stateDirName);
  return yield* withPublicationLock(
    root,
    access,
    Effect.gen(function* () {
      yield* io(stateDirectory, "Unable to open private plugin build state.", async () => {
        const created = await mkdir(stateDirectory, { mode: 0o700 }).then(
          () => true,
          (error: unknown) => {
            if (!isErrnoCode(error, "EEXIST")) throw error;
            return false;
          },
        );
        await privateDirectory(stateDirectory, access, created);
      });
      const batches = makeManagedFileBatches({
        ...stateOptions(root, access),
        backupRetention: "transaction",
      });
      if ((yield* batches.readJournal(root)) !== null) {
        if (!recoverPending) return yield* unfinishedBuild(root);
        yield* Effect.scoped(batches.recover(root));
      }
      const completedAt = yield* Clock.currentTimeMillis;
      const { request, outputs } = yield* io(
        root,
        "Unable to verify ownership of previous plugin outputs.",
        () => planPublication(root, files, access, completedAt),
      );
      yield* batches.run(request);
      return outputs;
    }),
  );
});

const readPluginBuildCompletion = async (
  pluginRoot: string,
  now: number,
  access: PrivateFileAccess,
): Promise<number | "invalid" | undefined> => {
  try {
    const root = await realpath(pluginRoot);
    if (!(await inspectStateDirectory(root, access))) return undefined;
    const { completedAt } = await readReceipt(root, access);
    return completedAt !== undefined && completedAt > now ? "invalid" : completedAt;
  } catch {
    return "invalid";
  }
};

export {
  assertPluginBuildSettled,
  preflightPluginBuildReceipt,
  publishPluginBuild,
  readPluginBuildCompletion,
  withPluginArtifact,
};
