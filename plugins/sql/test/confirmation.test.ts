import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime, Effect, Exit, Stream } from "effect";

import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

test("runs that delete and overwrite nothing never ask for confirmation", async () => {
  // Given a host that would fail the command on any question
  const directory = await mkdtemp(join(tmpdir(), "lando-sql-unasked-"));
  const harness = makeSqlTestDeps({ password: "test-password" });
  const deps = {
    ...harness.deps,
    listSnapshots: () => Effect.succeed([]),
    confirm: () => Effect.die("must not ask"),
  };
  try {
    // When nothing would be deleted or overwritten: a preview, an empty prune, a new export, a snapshot
    for (const input of [
      { action: "prune", preview: true },
      { action: "prune" },
      { action: "export", file: join(directory, "new.sql") },
      { action: "snapshot" },
    ] as const) {
      const exit = await Effect.runPromiseExit(Effect.scoped(executeDbCommand(deps, input)));
      // Then each one completes unattended
      expect([input, Exit.isSuccess(exit)]).toEqual([input, true]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("each question names what would be lost", async () => {
  // Given a database with data and three manual snapshots
  const directory = await mkdtemp(join(tmpdir(), "lando-sql-asked-"));
  const file = join(directory, "existing.sql");
  await Bun.write(file, "select 1;");
  const snapshots = ["a", "b", "c"].map((id, index) => ({
    id,
    createdAt: DateTime.makeUnsafe(index),
    store: { app: "app", store: "database-data" },
    ownerKey: "owner",
    metadata: { recoveryReason: "manual" },
  }));
  const question = async (input: Parameters<typeof executeDbCommand>[1], tables = "3") => {
    const asked: string[] = [];
    const harness = makeSqlTestDeps({ password: "test-password", countStdout: tables });
    await Effect.runPromiseExit(
      Effect.scoped(
        executeDbCommand(
          {
            ...harness.deps,
            listSnapshots: () => Effect.succeed(snapshots as never),
            confirm: ({ message }) =>
              Effect.andThen(
                Effect.sync(() => asked.push(message)),
                Effect.die("declined"),
              ),
          },
          input,
        ),
      ),
    );
    return asked;
  };
  try {
    expect(await question({ action: "reset" })).toEqual(["Reset database? This deletes all of its data."]);
    expect(await question({ action: "restore", snapshotId: "a" })).toEqual([
      "Restore database from a snapshot? This replaces its data.",
    ]);
    expect(await question({ action: "import", file })).toEqual([
      "Import into database? This replaces its data.",
    ]);
    expect(await question({ action: "import", file }, "0")).toEqual([
      "Import into database? This initializes it; there are no tables to replace.",
    ]);
    expect(await question({ action: "import", file: "-", stdio: { stdin: Stream.empty } })).toEqual([
      "Import from stdin into database? This replaces its data.",
    ]);
    expect(await question({ action: "export", file })).toEqual([
      `Overwrite the existing file ${file} with this export?`,
    ]);
    expect(await question({ action: "prune", keepLatest: 2 })).toEqual([
      "Delete 1 manual snapshot for database and keep the latest 2?",
    ]);
    expect(await question({ action: "prune", keepLatest: 0 })).toEqual([
      "Delete 3 manual snapshots for database and keep none?",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
