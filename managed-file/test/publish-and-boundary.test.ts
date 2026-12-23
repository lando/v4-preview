import { expect, spyOn, test } from "bun:test";
import {
  chmod,
  chown,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeManagedFileBatches } from "../src/batch.ts";
import { BATCH_JOURNAL_KEY } from "../src/batch-journal.ts";
import { managedStateDirForRoot, publishSingleFile } from "../src/publish-index.ts";
import { makeDiskBackend, makeManagedFileService } from "../src/service.ts";
import { makeSnapshotBoundary } from "../src/snapshot-boundary.ts";
import { failure, fixture, ownerOnlyFileAccess, scoped } from "./batch-fixture.ts";

const makeBoundary = (dataRoot: string) =>
  makeSnapshotBoundary({ journalRoot: () => dataRoot, privateFileAccess: ownerOnlyFileAccess });

test("publishSingleFile updates one file with a verified backup and leaves no journal", async () => {
  const { appRoot, dataRoot } = await fixture();
  const boundary = makeBoundary(dataRoot);
  const before = "name: v1\n";
  await writeFile(join(appRoot, ".lando.yml"), before);

  const result = await Effect.runPromise(
    publishSingleFile({
      appRoot,
      path: ".lando.yml",
      content: "name: v2\n",
      expectedBefore: { present: true, digest: sha256Hex(before) },
      journalRoot: () => dataRoot,
      privateFileAccess: ownerOnlyFileAccess,
    }),
  );

  expect(result).toEqual({ path: ".lando.yml", backup: `.lando.yml.bak.${sha256Hex(before)}` });
  expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe("name: v2\n");
  expect(await readFile(join(appRoot, result.backup ?? ""), "utf8")).toBe(before);
  expect(await Effect.runPromise(boundary.pending(appRoot))).toBeNull();
});

const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());

test.skipIf(otherGroup === undefined).each(["single file", "batch"] as const)(
  "%s publication keeps the replaced file's group and mode",
  async (route) => {
    const { appRoot, dataRoot, batches } = await fixture();
    const target = join(appRoot, ".lando.yml");
    await writeFile(target, "name: v1\n");
    await chown(target, process.getuid?.() ?? 0, otherGroup ?? 0);
    await chmod(target, 0o660);
    const write = { path: ".lando.yml", content: "name: v2\n" };
    if (route === "batch") await scoped(batches.run({ appRoot, operations: [{ kind: "write", ...write }] }));
    else
      await Effect.runPromise(
        publishSingleFile({
          appRoot,
          ...write,
          expectedBefore: { present: true, digest: sha256Hex("name: v1\n") },
          journalRoot: () => dataRoot,
          privateFileAccess: ownerOnlyFileAccess,
        }),
      );
    const info = await stat(target);
    expect(await readFile(target, "utf8")).toBe("name: v2\n");
    expect({ gid: info.gid, mode: info.mode & 0o777 }).toEqual({ gid: otherGroup ?? 0, mode: 0o660 });
  },
);

test.skipIf(otherGroup === undefined).each([
  { crash: "before the mode is applied", refused: false, before: 0o640, after: 0o640 },
  { crash: "before the mode is applied", refused: false, before: 0o660, after: 0o660 },
  { crash: "before the mode is applied", refused: true, before: 0o660, after: 0o600 },
  { crash: "before the mode is applied", refused: true, before: 0o664, after: 0o644 },
  { crash: "after the write", refused: true, before: 0o660, after: 0o600 },
  { crash: "after the write", refused: true, before: 0o664, after: 0o644 },
] as const)(
  "recovery never gives another group the replaced file's access: %o",
  async ({ crash, refused, before, after }) => {
    const stop = crash === "after the write" ? "after-mutation" : "committing";
    const { appRoot, batches } = await fixture((point) =>
      point === stop ? Effect.fail(new Error("stop")) : Effect.void,
    );
    const target = join(appRoot, ".lando.yml");
    await writeFile(target, "name: v1\n");
    await chown(target, process.getuid?.() ?? 0, otherGroup ?? 0);
    await chmod(target, before);
    const probe = await open(target, "r");
    const handles: { chown: typeof probe.chown } = Object.getPrototypeOf(probe);
    await probe.close();
    const refusal = refused
      ? spyOn(handles, "chown").mockRejectedValue(Object.assign(new Error("refused"), { code: "EPERM" }))
      : undefined;
    try {
      await failure(
        batches.run({ appRoot, operations: [{ kind: "write", path: ".lando.yml", content: "name: v2\n" }] }),
      );
      if (refusal !== undefined) expect(refusal).toHaveBeenCalled();
      if (stop === "committing") {
        const journal = await scoped(batches.readJournal(appRoot));
        const stageFile = journal?.entries[0]?.stageFile;
        if (journal === null || stageFile === undefined) throw new Error("Expected a staged entry");
        await rename(join(journal.stagingDir, stageFile), target);
      }
      expect(await scoped(batches.recover(appRoot))).toMatchObject({ action: "recovered" });
    } finally {
      refusal?.mockRestore();
    }
    const info = await stat(target);
    expect(await readFile(target, "utf8")).toBe("name: v2\n");
    expect({ inGroup: info.gid === otherGroup, mode: info.mode & 0o777 }).toEqual({
      inGroup: !refused,
      mode: after,
    });
  },
);

test("transaction-only backups protect an interrupted generated-file commit without adding output files", async () => {
  const { appRoot } = await fixture();
  const dataRoot = join(appRoot, ".private");
  const dist = join(appRoot, "dist");
  await mkdir(dataRoot);
  await mkdir(dist);
  await writeFile(join(dist, "index.js"), "old bundle");
  await writeFile(join(dist, "legacy.js"), "old chunk");
  const options = {
    journalRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
    backupRetention: "transaction" as const,
  };
  const interrupted = makeManagedFileBatches({
    ...options,
    checkpoint: (point, index) =>
      point === "after-mutation" && index === 0 ? Effect.fail("simulated interruption") : Effect.void,
  });

  expect(
    await failure(
      interrupted.run({
        appRoot,
        operations: [
          { kind: "write", path: "dist/index.js", content: "new bundle" },
          { kind: "remove", path: "dist/legacy.js" },
        ],
      }),
    ),
  ).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "checkpoint", phase: "commit" });
  const pending = await scoped(interrupted.pending(appRoot));
  expect(pending?.state).toBe("committing");
  const backup = pending?.backups.find((path) => path.endsWith("0.before"));
  if (backup === undefined) throw new Error("Expected a private staged backup");
  expect(backup.replaceAll("\\", "/")).toMatch(/^\.private\//u);
  expect(await readFile(join(appRoot, backup), "utf8")).toBe("old bundle");
  expect((await readdir(dist)).sort()).toEqual(["index.js", "legacy.js"]);

  const resumed = makeManagedFileBatches(options);
  await scoped(resumed.recover(appRoot));
  expect(await scoped(resumed.pending(appRoot))).toBeNull();
  expect(await readdir(dist)).toEqual(["index.js"]);
  expect(await readFile(join(dist, "index.js"), "utf8")).toBe("new bundle");
  await expect(lstat(join(appRoot, backup))).rejects.toMatchObject({ code: "ENOENT" });
}, 20_000);

test("transaction-only backups work when journalRoot is outside the app root", async () => {
  const { appRoot, dataRoot } = await fixture();
  const target = join(appRoot, ".lando.yml");
  await writeFile(target, "name: old\nruntime: 4\n");
  const options = {
    journalRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
    backupRetention: "transaction" as const,
  };
  const interrupted = makeManagedFileBatches({
    ...options,
    checkpoint: (point, index) =>
      point === "after-mutation" && index === 0 ? Effect.fail("simulated interruption") : Effect.void,
  });

  expect(
    await failure(
      interrupted.run({
        appRoot,
        operations: [
          { kind: "create", path: ".lando/add.yml", content: "services: {}\n" },
          {
            kind: "write",
            path: ".lando.yml",
            content: "name: old\nruntime: 4\nincludes:\n  - .lando/add.yml\n",
          },
        ],
      }),
    ),
  ).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "checkpoint", phase: "commit" });

  const pending = await scoped(interrupted.pending(appRoot));
  expect(pending?.state).toBe("committing");
  const backup = pending?.backups.find((path) => path.endsWith("1.before"));
  if (backup === undefined) throw new Error("Expected a private staged backup");
  expect(await readFile(backup, "utf8")).toBe("name: old\nruntime: 4\n");

  const resumed = makeManagedFileBatches(options);
  await scoped(resumed.recover(appRoot));
  expect(await scoped(resumed.pending(appRoot))).toBeNull();
  expect(await readFile(target, "utf8")).toBe("name: old\nruntime: 4\nincludes:\n  - .lando/add.yml\n");
  expect((await readdir(appRoot)).filter((name) => name.includes(".bak."))).toEqual([]);
  await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
}, 20_000);

test("publishSingleFile rejects expectedBefore mismatch without mutating the target", async () => {
  const { appRoot, dataRoot } = await fixture();
  await writeFile(join(appRoot, ".lando.yml"), "name: current\n");

  const error = await failure(
    publishSingleFile({
      appRoot,
      path: ".lando.yml",
      content: "name: next\n",
      expectedBefore: { present: true, digest: sha256Hex("name: stale\n") },
      journalRoot: () => dataRoot,
      privateFileAccess: ownerOnlyFileAccess,
    }),
  );

  expect(error).toMatchObject({
    _tag: "ManagedFileTransactionError",
    reason: "conflict",
    path: ".lando.yml",
  });
  expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe("name: current\n");
});

test("snapshot boundary catches a concurrent batch commit mid-read via generation stamp and retries", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  const boundary = makeBoundary(dataRoot);
  await writeFile(join(appRoot, "a.yml"), "v1\n");
  await writeFile(join(appRoot, "b.yml"), "v1\n");

  let attempts = 0;
  const result = await Effect.runPromise(
    boundary.withConsistentRead(appRoot, "read-only", () =>
      Effect.tryPromise(async () => {
        attempts += 1;
        const a = await readFile(join(appRoot, "a.yml"), "utf8");
        if (attempts === 1) {
          await scoped(
            batches.run({
              appRoot,
              operations: [
                { kind: "write", path: "a.yml", content: "v2\n" },
                { kind: "write", path: "b.yml", content: "v2\n" },
              ],
            }),
          );
        }
        const b = await readFile(join(appRoot, "b.yml"), "utf8");
        return { a, b };
      }),
    ),
  );

  expect(attempts).toBe(2);
  expect(result).toEqual({ a: "v2\n", b: "v2\n" });
});

test("commit preserves a concurrent user edit made between entries and leaves the journal recoverable", async () => {
  let rootRef = "";
  const { appRoot, batches } = await fixture((point, index) =>
    point === "after-mutation" && index === 0
      ? Effect.promise(() => writeFile(join(rootRef, "b.txt"), "USER EDIT"))
      : Effect.void,
  );
  rootRef = appRoot;
  await writeFile(join(appRoot, "a.txt"), "old a");
  await writeFile(join(appRoot, "b.txt"), "old b");

  const error = await failure(
    batches.run({
      appRoot,
      operations: [
        { kind: "write", path: "a.txt", content: "new a" },
        { kind: "write", path: "b.txt", content: "new b" },
      ],
    }),
  );

  expect(error).toMatchObject({
    _tag: "ManagedFileTransactionError",
    phase: "commit",
    reason: "conflict",
    path: "b.txt",
  });
  expect(await readFile(join(appRoot, "a.txt"), "utf8")).toBe("new a");
  expect(await readFile(join(appRoot, "b.txt"), "utf8")).toBe("USER EDIT");
  expect(await scoped(batches.pending(appRoot))).toMatchObject({ state: "committing", action: "recover" });
});

test("rejects escaping paths, symlinked targets, and dangling symlinks on create", async () => {
  const { appRoot, batches } = await fixture();
  await symlink(join(appRoot, "missing-target"), join(appRoot, "dangling.yml"));

  const escapeErr = await failure(
    batches.run({ appRoot, operations: [{ kind: "create", path: "../outside.yml", content: "x" }] }),
  );
  expect(escapeErr).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "path" });

  const danglingErr = await failure(
    batches.run({ appRoot, operations: [{ kind: "create", path: "dangling.yml", content: "x" }] }),
  );
  expect(danglingErr).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "path" });
  expect((await lstat(join(appRoot, "dangling.yml"))).isSymbolicLink()).toBe(true);
});

test("secret create commit and recovery leave an occupant that appears before publication untouched", async () => {
  let root = "";
  const { appRoot, batches } = await fixture((point) =>
    point === "committing"
      ? Effect.promise(() => writeFile(join(root, ".secret"), "user bytes", { mode: 0o600 }))
      : Effect.void,
  );
  root = appRoot;
  const target = join(appRoot, ".secret");
  const error = await failure(
    batches.run({
      appRoot,
      operations: [{ kind: "create", path: ".secret", content: "new secret", secret: true }],
    }),
  );
  expect(error).toMatchObject({ reason: "conflict", phase: "commit", path: ".secret" });
  expect(await readFile(target, "utf8")).toBe("user bytes");

  expect(await failure(batches.recover(appRoot))).toMatchObject({
    reason: "conflict",
    phase: "recover",
    conflicting: [".secret"],
  });
  expect(await readFile(target, "utf8")).toBe("user bytes");
});

test("newer-version and legacy v1/v2 journals fail closed without mutating files", async () => {
  const { appRoot, dataRoot } = await fixture();
  const boundary = makeBoundary(dataRoot);
  const stateDir = managedStateDirForRoot(appRoot, dataRoot);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const journalPath = join(stateDir, BATCH_JOURNAL_KEY);

  await writeFile(journalPath, JSON.stringify({ version: 99, data: {} }), { mode: 0o600 });
  const newerErr = await failure(boundary.ensureConsistent(appRoot));
  expect(newerErr).toMatchObject({
    _tag: "ManagedFileTransactionError",
    reason: "journal",
    cause: { _tag: "StateStoreError", reason: "newer-version", storedVersion: 99, supportedVersion: 3 },
  });

  await writeFile(
    journalPath,
    JSON.stringify({ version: 2, data: { id: "old", root: appRoot, state: "committing", entries: [] } }),
    { mode: 0o600 },
  );
  const legacyErr = await failure(boundary.ensureConsistent(appRoot));
  expect(legacyErr).toMatchObject({
    _tag: "ManagedFileTransactionError",
    reason: "journal",
    phase: "inspect",
  });
});

test.each([
  { secret: false, mode: 0o644 },
  { secret: true, mode: 0o700 },
])("recovery finishes a linked create with secret=$secret", async ({ secret, mode }) => {
  const { appRoot, batches } = await fixture((point) =>
    point === "committing" ? Effect.fail(new Error("stop-before-publish")) : Effect.void,
  );
  const content = "name: demo\n";
  await failure(
    batches.run({
      appRoot,
      operations: [{ kind: "create", path: ".lando.yml", content, mode, secret }],
    }),
  );
  const journal = await scoped(batches.readJournal(appRoot));
  if (journal === null) throw new Error("Expected committing journal");
  const stageFile = journal.entries[0]?.stageFile;
  if (stageFile === undefined) throw new Error("Expected stageFile");

  // Simulate a kill immediately after link(stage, target), before unlink and chmod.
  await link(join(journal.stagingDir, stageFile), join(appRoot, ".lando.yml"));
  expect((await lstat(join(appRoot, ".lando.yml"))).nlink).toBe(2);

  const outcome = await scoped(batches.recover(appRoot));
  expect(outcome).toEqual({ id: journal.id, action: "recovered" });
  const targetStats = await lstat(join(appRoot, ".lando.yml"));
  expect(targetStats.nlink).toBe(1);
  if (process.platform !== "win32") expect(targetStats.mode & 0o777).toBe(mode);
  expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe(content);
});

test.each([
  { secret: false, mode: 0o644 },
  { secret: true, mode: 0o600 },
  { secret: true, mode: 0o700 },
])(
  "recovery accepts a cross-fs copy with secret=$secret mode=$mode and a stage",
  async ({ secret, mode }) => {
    const { appRoot, batches } = await fixture((point) =>
      point === "committing" ? Effect.fail(new Error("stop-before-publish")) : Effect.void,
    );
    const content = "name: cross-fs\n";
    await failure(
      batches.run({
        appRoot,
        operations: [{ kind: "create", path: ".lando.yml", content, mode, secret }],
      }),
    );
    const journal = await scoped(batches.readJournal(appRoot));
    if (journal === null) throw new Error("Expected committing journal");
    const stageFile = journal.entries[0]?.stageFile;
    if (stageFile === undefined) throw new Error("Expected stageFile");

    // Simulate a cross-fs copy landing on target (distinct inode, nlink=1) while stage remains in stagingDir.
    // A secret copy lands as 0600 and gets its final mode only after the stage is gone.
    await writeFile(join(appRoot, ".lando.yml"), content, { mode: secret ? 0o600 : mode });
    expect((await lstat(join(journal.stagingDir, stageFile))).isFile()).toBe(true);

    const outcome = await scoped(batches.recover(appRoot));
    expect(outcome).toEqual({ id: journal.id, action: "recovered" });
    expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe(content);
    if (process.platform !== "win32")
      expect((await lstat(join(appRoot, ".lando.yml"))).mode & 0o777).toBe(mode);
    await expect(lstat(journal.stagingDir)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("secret create recovery applies the requested mode after stage removal without losing user edits", async () => {
  const { appRoot, batches } = await fixture((point) =>
    point === "committing" ? Effect.fail("stop before publish") : Effect.void,
  );
  await failure(
    batches.run({
      appRoot,
      operations: [{ kind: "create", path: ".secret", content: "original", mode: 0o700, secret: true }],
    }),
  );
  const journal = await scoped(batches.readJournal(appRoot));
  const stage = journal?.entries[0]?.stageFile;
  if (journal === null || stage === undefined) throw new Error("Expected a committing stage");
  // Simulate publication interrupted after removing the stage, before chmod.
  const target = join(appRoot, ".secret");
  await rename(join(journal.stagingDir, stage), target);
  await writeFile(target, "user edit");

  expect(await scoped(batches.recover(appRoot))).toEqual({ id: journal.id, action: "recovered" });

  expect(await readFile(target, "utf8")).toBe("user edit");
  if (process.platform !== "win32") expect((await lstat(target)).mode & 0o777).toBe(0o700);
});

test("snapshot boundary rejects a symlinked app-key state directory on the fast path", async () => {
  const { root, appRoot, dataRoot } = await fixture();
  const boundary = makeBoundary(dataRoot);
  const stateDir = managedStateDirForRoot(appRoot, dataRoot);
  const outside = join(root, "outside");
  await mkdir(outside);
  await mkdir(join(dataRoot, "managed-files"), { recursive: true });
  await symlink(outside, stateDir);

  const error = await failure(boundary.assertReadable(appRoot));
  expect(error).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "journal", phase: "inspect" });
});

test("publishSingleFile refuses to write into an active committing batch under the lock", async () => {
  const { appRoot, dataRoot, batches } = await fixture((point) =>
    point === "committing" ? Effect.fail(new Error("stop-mid-batch")) : Effect.void,
  );
  await writeFile(join(appRoot, ".lando.yml"), "name: v1\n");
  await failure(
    batches.run({ appRoot, operations: [{ kind: "write", path: ".lando.yml", content: "name: v2\n" }] }),
  );

  const error = await failure(
    publishSingleFile({
      appRoot,
      path: ".lando.yml",
      content: "name: migrate\n",
      journalRoot: () => dataRoot,
      privateFileAccess: ownerOnlyFileAccess,
    }),
  );
  expect(error).toMatchObject({ _tag: "ManagedFileTransactionError", reason: "pending-transaction" });
  expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe("name: v1\n");
  const appEntries = await readdir(appRoot);
  expect(appEntries.some((name) => name.startsWith(".lando-tmp."))).toBe(false);
});

test("remove refuses substring markers without prefix or ownership proof, and ensureBlock respects foreign owner", async () => {
  const { appRoot } = await fixture();
  const backend = await Effect.runPromise(
    makeDiskBackend({ defaultBase: () => appRoot, privateFileAccess: ownerOnlyFileAccess }),
  );
  const service = await Effect.runPromise(makeManagedFileService(backend));

  await writeFile(join(appRoot, "notes.txt"), "Do not copy lando-generated:foo owner=a sha256=0000\n");
  const removedSub = await Effect.runPromise(
    service.remove({ owner: "a", path: PortablePath.make("notes.txt"), base: appRoot }),
  );
  expect(removedSub.entries).toEqual([]);
  expect(await readFile(join(appRoot, "notes.txt"), "utf8")).toContain("Do not copy");

  await writeFile(join(appRoot, "legacy.txt"), "# lando-generated:legacy — managed by Lando\nbody\n");
  const removedLegacy = await Effect.runPromise(
    service.remove({ owner: "a", path: PortablePath.make("legacy.txt"), base: appRoot }),
  );
  expect(removedLegacy.entries).toEqual([]);

  await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner-a:.env",
          owner: "owner-a",
          path: PortablePath.make(".env"),
          base: AbsolutePath.make(appRoot),
          mode: "block",
          format: "env",
          marker: "dotenv",
          content: { kind: "structured", data: { FOO: "1" } },
        },
      ]),
    ),
  );
  const foreignErr = await failure(
    service.apply([
      {
        id: "owner-b:.env",
        owner: "owner-b",
        path: PortablePath.make(".env"),
        base: AbsolutePath.make(appRoot),
        mode: "block",
        format: "env",
        marker: "dotenv",
        content: { kind: "structured", data: { FOO: "2" } },
        ensureBlock: { notice: "Owned by B" },
      },
    ]),
  );
  expect(foreignErr).toMatchObject({ _tag: "ManagedFileError", reason: "conflict" });
});

test("remove guards against concurrent edits and rejects invalid UTF-8 bytes", async () => {
  const { appRoot } = await fixture();
  let mutateTarget: (() => Promise<void>) | undefined;
  const backend = await Effect.runPromise(
    makeDiskBackend({
      defaultBase: () => appRoot,
      privateFileAccess: ownerOnlyFileAccess,
      beforeCommitCheck: async () => {
        const action = mutateTarget;
        mutateTarget = undefined;
        if (action !== undefined) await action();
      },
    }),
  );
  const service = await Effect.runPromise(makeManagedFileService(backend));

  // Concurrent edit before file-mode unlink reports conflict and preserves the edit.
  const filePath = join(appRoot, "skill.md");
  await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner:skill",
          owner: "owner",
          path: PortablePath.make("skill.md"),
          base: AbsolutePath.make(appRoot),
          mode: "file",
          format: "text",
          content: { kind: "text", value: "v1\n" },
        },
      ]),
    ),
  );
  mutateTarget = () => writeFile(filePath, "user concurrent edit\n");
  const fileRemoved = await Effect.runPromise(
    service.remove({ owner: "owner", path: PortablePath.make("skill.md"), base: appRoot }),
  );
  expect(fileRemoved.entries[0]?.action).toBe("conflict");
  expect(await readFile(filePath, "utf8")).toBe("user concurrent edit\n");

  // Invalid UTF-8 fails with decode instead of rewriting lossily.
  await writeFile(join(appRoot, "bad.txt"), Buffer.from([0xff, 0xfe, 0x00]));
  const decodeErr = await failure(
    service.remove({ owner: "owner", path: PortablePath.make("bad.txt"), base: appRoot }),
  );
  expect(decodeErr).toMatchObject({ _tag: "ManagedFileError", reason: "decode", operation: "remove" });
});

test("JSON marker colliding key and CRLF block bodies hash cleanly on update and remove", async () => {
  const { appRoot } = await fixture();
  const backend = await Effect.runPromise(
    makeDiskBackend({ defaultBase: () => appRoot, privateFileAccess: ownerOnlyFileAccess }),
  );
  const service = await Effect.runPromise(makeManagedFileService(backend));

  // JSON body carrying a colliding x-lando-generated key still updates and removes without false conflict.
  await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner:cfg",
          owner: "owner",
          path: PortablePath.make("cfg.json"),
          base: AbsolutePath.make(appRoot),
          mode: "file",
          format: "json",
          content: { kind: "structured", data: { a: 1, "x-lando-generated": "user-val" } },
        },
      ]),
    ),
  );
  const jsonUpdate = await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner:cfg",
          owner: "owner",
          path: PortablePath.make("cfg.json"),
          base: AbsolutePath.make(appRoot),
          mode: "file",
          format: "json",
          content: { kind: "structured", data: { a: 2 } },
        },
      ]),
    ),
  );
  expect(jsonUpdate.entries[0]?.action).toBe("update");

  // CRLF block body hashes identically across composeBlock and parseBlockMeta.
  await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner:crlf",
          owner: "owner",
          path: PortablePath.make("notes.txt"),
          base: AbsolutePath.make(appRoot),
          mode: "block",
          format: "text",
          marker: "blk",
          content: { kind: "text", value: "line1\r\nline2\r\n" },
        },
      ]),
    ),
  );
  const blockUpdate = await Effect.runPromise(
    Effect.scoped(
      service.apply([
        {
          id: "owner:crlf",
          owner: "owner",
          path: PortablePath.make("notes.txt"),
          base: AbsolutePath.make(appRoot),
          mode: "block",
          format: "text",
          marker: "blk",
          content: { kind: "text", value: "line1\r\nline3\r\n" },
        },
      ]),
    ),
  );
  expect(blockUpdate.entries[0]?.action).toBe("update");
});

test("recovery skips readConditions for applied-needs-mode targets", async () => {
  const { appRoot, batches } = await fixture((point) =>
    point === "committing" ? Effect.fail(new Error("stop-before-publish")) : Effect.void,
  );
  const before = "name: old\n";
  const after = "name: new\n";
  await writeFile(join(appRoot, ".lando.yml"), before, { mode: 0o644 });
  await failure(
    batches.run({
      appRoot,
      readConditions: [{ path: ".lando.yml", expectedBefore: { present: true, digest: sha256Hex(before) } }],
      operations: [{ kind: "write", path: ".lando.yml", content: after }],
    }),
  );
  const journal = await scoped(batches.readJournal(appRoot));
  if (journal === null) throw new Error("Expected committing journal");
  const stageFile = journal.entries[0]?.stageFile;
  if (stageFile === undefined) throw new Error("Expected stageFile");

  // Simulate rename succeeded (target has after bytes at stage mode 0o600, stage gone) before chmod(0o644).
  await rename(join(journal.stagingDir, stageFile), join(appRoot, ".lando.yml"));

  const outcome = await scoped(batches.recover(appRoot));
  expect(outcome).toEqual({ id: journal.id, action: "recovered" });
  expect(await readFile(join(appRoot, ".lando.yml"), "utf8")).toBe(after);
  if (process.platform !== "win32")
    expect((await lstat(join(appRoot, ".lando.yml"))).mode & 0o777).toBe(0o644);
});
