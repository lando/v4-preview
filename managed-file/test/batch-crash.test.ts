import { expect, test } from "bun:test";
import { chmod, lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { type BatchPhase, type BatchRequest, makeManagedFileBatches } from "../src/batch.ts";
import { failure, fixture, ownerOnlyFileAccess, scoped } from "./batch-fixture.ts";

const crash = (
  dataRoot: string,
  point: "during-backup" | "stage-created" | "after-mutation",
  request: BatchRequest,
) => {
  const child = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "batch-crash-child.ts"),
      dataRoot,
      point,
      JSON.stringify(request),
    ],
    { timeout: 4_000, stderr: "pipe" },
  );
  if (child.exitCode !== 137 || child.signalCode !== undefined) {
    throw new Error(`Expected exit(137) at ${point}; got ${child.exitCode}: ${child.stderr?.toString()}`);
  }
};

test.each([
  ["root/file", "root/file/child/deep"],
  ["root/file/child/deep", "root/file"],
] as const)("refuses a file and nested child in the same plan: %s, %s", async (first, second) => {
  const { appRoot, batches } = await fixture();
  const result = await failure(
    batches.run({
      appRoot,
      operations: [first, second].map((path) => ({ kind: "create", path, content: "data" })),
    }),
  );
  expect(result).toMatchObject({ reason: "path", phase: "prepare" });
  expect(await readdir(appRoot)).toEqual([]);
  expect(await scoped(batches.readJournal(appRoot))).toBeNull();
});

test("allows siblings that merely share a file-name prefix", async () => {
  const { appRoot, batches } = await fixture();
  await scoped(
    batches.run({
      appRoot,
      operations: [
        { kind: "create", path: "root/file", content: "first" },
        { kind: "create", path: "root/file-other/child", content: "second" },
      ],
    }),
  );
  expect(await readFile(join(appRoot, "root/file"), "utf8")).toBe("first");
  expect(await readFile(join(appRoot, "root/file-other/child"), "utf8")).toBe("second");
});

test("a failed parallel create waits for its sibling and recovers a non-prefix result", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  const rightStarted = Promise.withResolvers<void>();
  const leftFailing = Promise.withResolvers<void>();
  let rightFinished = false;
  const observations: [BatchPhase, number?][] = [];
  const coordinator = makeManagedFileBatches({
    journalRoot: () => dataRoot,
    parallelCreateTail: "node_modules",
    observePhase: (phase, elapsedMs) => {
      observations.push(elapsedMs === undefined ? [phase] : [phase, elapsedMs]);
      throw new Error("report pipe closed");
    },
    privateFileAccess: {
      ...ownerOnlyFileAccess,
      verify: async (path) => {
        await ownerOnlyFileAccess.verify(path);
        if (path.endsWith("1.stage")) {
          await rightStarted.promise;
          leftFailing.resolve();
          throw new Error("private stage verification failed");
        }
        if (path.endsWith("2.stage")) {
          rightStarted.resolve();
          await leftFailing.promise;
          expect(await readFile(join(appRoot, "package.json"), "utf8")).toBe("authored");
          rightFinished = true;
        }
      },
    },
  });
  const result = await failure(
    coordinator.run({
      appRoot,
      operations: [
        { kind: "create", path: "package.json", content: "authored" },
        { kind: "create", path: "node_modules/left", content: "left" },
        { kind: "create", path: "node_modules/right", content: "right" },
      ],
    }),
  );
  expect(result).toMatchObject({ reason: "io", phase: "commit" });
  expect(rightFinished).toBe(true);
  expect(observations).toEqual([
    ["batch-plan"],
    ["batch-plan", expect.any(Number)],
    ["batch-staging"],
    ["batch-staging", expect.any(Number)],
    ["batch-verification"],
    ["batch-verification", expect.any(Number)],
    ["batch-publication"],
  ]);
  await expect(lstat(join(appRoot, "node_modules/left"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(appRoot, "node_modules/right"), "utf8")).toBe("right");
  expect(await scoped(batches.pending(appRoot))).toMatchObject({ state: "committing" });
  expect(await scoped(batches.recover(appRoot))).toMatchObject({ action: "recovered" });
  expect(await readFile(join(appRoot, "node_modules/left"), "utf8")).toBe("left");
  expect(await scoped(batches.readJournal(appRoot))).toBeNull();
}, 20_000);

test("#3067 preserves an empty canonical backup and publishes complete bytes to an alternate name", async () => {
  const { appRoot, batches } = await fixture();
  const before = Buffer.from([0xff, 0x00, 0x09]);
  const canonical = `target.bak.${sha256Hex(before)}`;
  await writeFile(join(appRoot, "target"), before);
  await writeFile(join(appRoot, canonical), "", { mode: 0o600 });

  const result = await scoped(
    batches.run({ appRoot, operations: [{ kind: "write", path: "target", content: "after" }] }),
  );

  const [backup] = result.backups;
  if (backup === undefined) throw new Error("Missing backup receipt");
  expect(result.backups).toEqual([backup]);
  expect(backup.slice(0, canonical.length + 1)).toBe(`${canonical}.`);
  expect(await readFile(join(appRoot, backup))).toEqual(before);
  expect(await readFile(join(appRoot, canonical), "utf8")).toBe("");
  expect(await readFile(join(appRoot, "target"), "utf8")).toBe("after");
});

test("#3067 a process exit before backup bytes leaves no truncated canonical backup and permits retry", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  const request: BatchRequest = {
    appRoot,
    operations: [{ kind: "write", path: "target", content: "after" }],
  };
  const canonical = `target.bak.${sha256Hex("before")}`;
  await writeFile(join(appRoot, "target"), "before");

  crash(dataRoot, "during-backup", request);

  expect(await readFile(join(appRoot, "target"), "utf8")).toBe("before");
  await expect(lstat(join(appRoot, canonical))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await scoped(batches.pending(appRoot))).toMatchObject({ state: "staging", action: "cleanup" });
  expect((await scoped(batches.run(request))).backups).toEqual([canonical]);
  expect(await readFile(join(appRoot, canonical), "utf8")).toBe("before");
});

test.each(["recovery", "next batch"] as const)(
  "#3068 a process exit during staging leaves payloads outside the app; %s cleans up",
  async (cleanup) => {
    const { appRoot, dataRoot, batches } = await fixture();
    const request: BatchRequest = {
      appRoot,
      operations: [{ kind: "create", path: "nested/target", content: "private payload", mode: 0o600 }],
    };

    crash(dataRoot, "stage-created", request);

    const journal = await scoped(batches.readJournal(appRoot));
    if (journal === null) throw new Error("Missing durable staging journal");
    expect(journal.state).toBe("staging");
    expect(await readdir(appRoot)).toEqual([]);
    const [stage] = await readdir(journal.stagingDir);
    if (stage === undefined) throw new Error("Missing private stage");
    expect(await readFile(join(journal.stagingDir, stage), "utf8")).toBe("private payload");
    if (process.platform !== "win32") {
      expect((await lstat(journal.stagingDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(journal.stagingDir, stage))).mode & 0o777).toBe(0o600);
    }
    if (cleanup === "recovery") {
      expect(await scoped(batches.recover(appRoot))).toEqual({ id: journal.id, action: "cleaned" });
      expect(await readdir(appRoot)).toEqual([]);
    } else {
      await scoped(batches.run(request));
      expect(await readFile(join(appRoot, "nested/target"), "utf8")).toBe("private payload");
    }
    await expect(lstat(journal.stagingDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await scoped(batches.readJournal(appRoot))).toBeNull();
  },
);

test.each(["retry", "discard"] as const)(
  "an interrupted commit respects persisted read prerequisites and can %s after conflict",
  async (resolution) => {
    const { appRoot, dataRoot, batches } = await fixture();
    const aBackup = `a.bak.${sha256Hex("old a")}`;
    const bBackup = `b.bak.${sha256Hex("old b")}`;
    const readConditions = [
      { path: "source", expectedBefore: { present: true, digest: sha256Hex("original source") } },
    ] as const;
    await writeFile(join(appRoot, "source"), "original source");
    await writeFile(join(appRoot, "a"), "old a");
    await writeFile(join(appRoot, "b"), "old b");
    crash(dataRoot, "after-mutation", {
      appRoot,
      readConditions,
      operations: [
        { kind: "write", path: "a", content: "new a" },
        { kind: "write", path: "b", content: "new b" },
      ],
    });
    const journal = await scoped(batches.readJournal(appRoot));
    if (journal === null) throw new Error("Missing durable committing journal");
    expect(journal).toMatchObject({ state: "committing", readConditions });
    await writeFile(join(appRoot, "source"), "user edit");

    expect(await failure(batches.recover(appRoot))).toMatchObject({
      _tag: "ManagedFileTransactionError",
      phase: "recover",
      reason: "conflict",
      applied: ["a"],
      pending: ["b"],
      conflicting: ["source"],
      backups: [aBackup, bBackup],
    });
    expect(await scoped(batches.pending(appRoot))).toMatchObject({ state: "committing", action: "recover" });
    expect(await readFile(join(appRoot, "source"), "utf8")).toBe("user edit");
    expect(await readFile(join(appRoot, "a"), "utf8")).toBe("new a");
    expect(await readFile(join(appRoot, "b"), "utf8")).toBe("old b");

    if (resolution === "retry") {
      await writeFile(join(appRoot, "source"), "original source");
      expect(await scoped(batches.recover(appRoot))).toEqual({ id: journal.id, action: "recovered" });
      expect(await readFile(join(appRoot, "b"), "utf8")).toBe("new b");
    } else {
      expect(await scoped(batches.discard(appRoot))).toEqual({ id: journal.id, action: "discarded" });
      expect(await readFile(join(appRoot, "source"), "utf8")).toBe("user edit");
      expect(await readFile(join(appRoot, "b"), "utf8")).toBe("old b");
    }
    expect(await readFile(join(appRoot, aBackup), "utf8")).toBe("old a");
    expect(await readFile(join(appRoot, bBackup), "utf8")).toBe("old b");
    expect(await scoped(batches.pending(appRoot))).toBeNull();
    await expect(lstat(journal.stagingDir)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("a write keeps the file's mode unless the operation names one, even for the same bytes", async () => {
  if (process.platform === "win32") return;
  const { appRoot, batches } = await fixture();
  const target = join(appRoot, "run.sh");
  await writeFile(target, "#!/bin/sh\n");
  await chmod(target, 0o640);
  const write = async (content: string, mode?: number) => {
    const receipt = await scoped(
      batches.run({
        appRoot,
        operations: [{ kind: "write", path: "run.sh", content, ...(mode === undefined ? {} : { mode }) }],
      }),
    );
    return { written: receipt.written, mode: (await lstat(target)).mode & 0o777 };
  };
  expect(await write("#!/bin/sh\necho\n")).toEqual({ written: ["run.sh"], mode: 0o640 });
  expect(await write("#!/bin/sh\necho\n", 0o751)).toEqual({ written: ["run.sh"], mode: 0o751 });
  expect(await readFile(target, "utf8")).toBe("#!/bin/sh\necho\n");
});

test("an interrupted empty-tree create has one exact request and staging identity", async () => {
  const { appRoot, dataRoot, batches } = await fixture();
  const request: BatchRequest = {
    appRoot,
    operations: [
      { kind: "create", path: "project.txt", content: "authored" },
      { kind: "create", path: "nested/tool", content: "dependency", mode: 0o755 },
    ],
  };
  crash(dataRoot, "after-mutation", request);
  const journal = await scoped(batches.readJournal(appRoot));
  if (journal === null) throw new Error("Missing durable create journal");
  expect(journal.state).toBe("committing");
  expect(await scoped(batches.matchesEmptyCreate(journal, request))).toBe(true);
  const [first, second] = request.operations;
  if (first?.kind !== "create" || second?.kind !== "create") throw new Error("Expected create operations");
  for (const operations of [
    [{ ...first, content: "different" }, second],
    [first, { ...second, mode: 0o644 }],
    [second, first],
    [first, { ...second, path: "nested/other" }],
  ]) {
    expect(await scoped(batches.matchesEmptyCreate(journal, { ...request, operations }))).toBe(false);
  }
  expect(
    await scoped(batches.matchesEmptyCreate({ ...journal, stagingDir: join(dataRoot, "foreign") }, request)),
  ).toBe(false);
  expect(await scoped(batches.matchesEmptyCreate({ ...journal, directoryPolicy: [] }, request))).toBe(false);
  await expect(lstat(join(appRoot, "nested/tool"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await scoped(batches.readJournal(appRoot))).toEqual(journal);
  expect(await scoped(batches.recover(appRoot, { id: journal.id, state: journal.state }))).toEqual({
    id: journal.id,
    action: "recovered",
  });
  expect(await readFile(join(appRoot, "nested/tool"), "utf8")).toBe("dependency");
});

test("phase observer records completed clean publication without changing the receipt", async () => {
  const { appRoot, dataRoot } = await fixture();
  const phases: [BatchPhase, number?][] = [];
  const batches = makeManagedFileBatches({
    journalRoot: () => dataRoot,
    privateFileAccess: ownerOnlyFileAccess,
    parallelCreateTail: "node_modules",
    observePhase: (phase, elapsedMs) => phases.push(elapsedMs === undefined ? [phase] : [phase, elapsedMs]),
  });
  await scoped(
    batches.run({ appRoot, operations: [{ kind: "create", path: "node_modules/example", content: "done" }] }),
  );
  expect(await readFile(join(appRoot, "node_modules/example"), "utf8")).toBe("done");
  expect(await scoped(batches.readJournal(appRoot))).toBeNull();
  expect(phases).toEqual([
    ["batch-plan"],
    ["batch-plan", expect.any(Number)],
    ["batch-staging"],
    ["batch-staging", expect.any(Number)],
    ["batch-verification"],
    ["batch-verification", expect.any(Number)],
    ["batch-publication"],
    ["batch-publication", expect.any(Number)],
    ["batch-cleanup"],
    ["batch-cleanup", expect.any(Number)],
  ]);
});
