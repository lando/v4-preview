import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { Schema } from "effect";
import { batchError } from "./batch-error.ts";
import {
  type BatchEntry,
  type BatchJournal,
  type BatchReadCondition,
  type DirectoryPolicy,
  ExpectedBefore,
} from "./batch-journal.ts";
import { modesMatch, readVerifiedFile, resolveContainedPath, statMaybe } from "./fs-safety.ts";

const SafeMode = Schema.Number.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
);

export const BatchRequest = Schema.Struct({
  appRoot: Schema.String,
  readConditions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, expectedBefore: ExpectedBefore })),
  ),
  operations: Schema.Array(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("write"),
        path: Schema.String,
        content: Schema.Union([Schema.String, Schema.Uint8Array]),
        secret: Schema.optionalKey(Schema.Boolean),
        /** Replaces the mode the file has. `secret` wins over it. */
        mode: Schema.optionalKey(SafeMode),
        expectedBefore: Schema.optionalKey(ExpectedBefore),
      }),
      Schema.Struct({
        kind: Schema.Literal("create"),
        path: Schema.String,
        content: Schema.Union([Schema.String, Schema.Uint8Array]),
        secret: Schema.optionalKey(Schema.Boolean),
        mode: Schema.optionalKey(SafeMode),
      }),
      Schema.Struct({
        kind: Schema.Literal("remove"),
        path: Schema.String,
        expectedBefore: Schema.optionalKey(ExpectedBefore),
      }),
    ]),
  ),
});
export type BatchRequest = typeof BatchRequest.Type;

export interface PlannedBatchEntry {
  readonly entry: BatchEntry;
  readonly beforeBytes: Uint8Array;
  readonly afterBytes: Uint8Array;
}

const toBytes = (content: string | Uint8Array): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);

const createEntry = (
  op: Extract<BatchRequest["operations"][number], { kind: "create" }>,
  bytes: Uint8Array,
  index: number,
): BatchEntry => {
  const base = {
    path: op.path,
    kind: "create",
    before: { present: false },
    stageFile: `${index}.stage`,
  } as const;
  if (op.secret === true) {
    const mode = op.mode ?? 0o600;
    if ((mode & 0o077) !== 0) {
      throw batchError("path", "prepare", {
        path: op.path,
        detail: "Secret create modes must not grant group or other permissions.",
      });
    }
    return { ...base, secret: true, after: { present: true, mode } };
  }
  return { ...base, after: { present: true, digest: sha256Hex(bytes), mode: op.mode ?? 0o644 } };
};

/** Match a create-only plan for a formerly empty tree, without consulting its
 * now partially published files. Recovery still verifies the actual entries. */
export const matchesEmptyCreateIntent = (journal: BatchJournal, request: BatchRequest): boolean => {
  if (
    journal.root !== request.appRoot ||
    (request.readConditions?.length ?? 0) !== 0 ||
    journal.readConditions.length !== 0 ||
    journal.entries.length !== request.operations.length
  )
    return false;

  const directories = new Set<string>();
  for (const [index, op] of request.operations.entries()) {
    if (op.kind !== "create" || op.secret === true || isAbsolute(op.path)) return false;
    const path = relative(request.appRoot, resolve(request.appRoot, op.path));
    if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
    if (
      canonicalJson(journal.entries[index]) !==
      canonicalJson(createEntry({ ...op, path }, toBytes(op.content), index))
    )
      return false;
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) directories.add(parent);
  }

  return (
    journal.directoryPolicy.length === directories.size &&
    journal.directoryPolicy.every(({ path }) => directories.delete(path)) &&
    directories.size === 0
  );
};

export const verifyReadConditions = async (input: {
  readonly root: string;
  readonly conditions: readonly BatchReadCondition[];
  readonly skipPaths?: ReadonlySet<string>;
  readonly phase: "prepare" | "commit" | "recover";
}): Promise<void> => {
  for (const condition of input.conditions) {
    if (input.skipPaths?.has(condition.path)) continue;
    const { absolutePath } = await resolveContainedPath({
      root: input.root,
      relativePath: condition.path,
      checkTargetRegular: true,
    });
    const actual = await readVerifiedFile(absolutePath);
    const expected = condition.expectedBefore;
    if (
      expected.present !== actual.present ||
      (expected.present && (!actual.present || expected.digest !== actual.digest))
    ) {
      throw batchError("conflict", input.phase, {
        path: condition.path,
        conflicting: [condition.path],
      });
    }
  }
};

export const planBatch = async (
  root: string,
  request: BatchRequest,
): Promise<{
  readonly entries: readonly PlannedBatchEntry[];
  readonly directoryPolicy: readonly DirectoryPolicy[];
}> => {
  await verifyReadConditions({ root, conditions: request.readConditions ?? [], phase: "prepare" });
  const planned: PlannedBatchEntry[] = [];
  const directoryPolicy: DirectoryPolicy[] = [];
  const seenDirs = new Set<string>();
  const seenTargets = new Set<string>();

  for (const op of request.operations) {
    if (op.kind === "create") {
      const resolved = await resolveContainedPath({
        root,
        relativePath: op.path,
        allowMissingParents: true,
        checkTargetRegular: true,
      });
      if (seenTargets.has(resolved.absolutePath)) throw batchError("path", "prepare", { path: op.path });
      seenTargets.add(resolved.absolutePath);
      if ((await statMaybe(resolved.absolutePath)) !== null) {
        throw batchError("conflict", "prepare", { path: op.path, conflicting: [op.path] });
      }
      for (const parent of resolved.missingParents) {
        if (seenDirs.has(parent)) continue;
        seenDirs.add(parent);
        directoryPolicy.push({ path: parent, action: "create-if-absent" });
      }
      const afterBytes = toBytes(op.content);
      planned.push({
        entry: createEntry({ ...op, path: resolved.normalizedRelative }, afterBytes, planned.length),
        beforeBytes: new Uint8Array(),
        afterBytes,
      });
      continue;
    }

    const resolved = await resolveContainedPath({
      root,
      relativePath: op.path,
      allowMissingParents: false,
      checkTargetRegular: true,
    });
    if (seenTargets.has(resolved.absolutePath)) throw batchError("path", "prepare", { path: op.path });
    seenTargets.add(resolved.absolutePath);
    const before = await readVerifiedFile(resolved.absolutePath);
    if (op.expectedBefore !== undefined) {
      if (
        op.expectedBefore.present !== before.present ||
        (op.expectedBefore.present && (!before.present || op.expectedBefore.digest !== before.digest))
      ) {
        throw batchError("conflict", "prepare", { path: op.path, conflicting: [op.path] });
      }
    }
    if (op.kind === "remove") {
      if (!before.present) continue;
      planned.push({
        entry: {
          path: resolved.normalizedRelative,
          kind: "remove",
          before: { present: true, digest: before.digest, mode: before.mode },
          after: { present: false },
        },
        beforeBytes: before.bytes,
        afterBytes: new Uint8Array(),
      });
      continue;
    }
    const afterBytes = toBytes(op.content);
    const afterMode = op.secret ? 0o600 : (op.mode ?? (before.present ? before.mode & 0o777 : 0o600));
    const afterDigest = sha256Hex(afterBytes);
    if (before.present && before.digest === afterDigest && modesMatch(before.mode, afterMode)) continue;
    planned.push({
      entry: {
        path: resolved.normalizedRelative,
        kind: "write",
        before: before.present
          ? { present: true, digest: before.digest, mode: before.mode }
          : { present: false },
        after: { present: true, digest: afterDigest, mode: afterMode },
        stageFile: `${planned.length}.stage`,
        ...(op.secret ? { secret: true } : {}),
      },
      beforeBytes: before.bytes,
      afterBytes,
    });
  }

  for (const target of seenTargets) {
    for (
      let parent = dirname(target);
      parent !== root && parent !== dirname(parent);
      parent = dirname(parent)
    ) {
      if (seenTargets.has(parent)) throw batchError("path", "prepare");
    }
  }
  return { entries: planned, directoryPolicy };
};
