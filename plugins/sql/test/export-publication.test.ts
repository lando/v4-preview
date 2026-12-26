import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostFileScope } from "@lando/data-mover/host-file";
import { Effect, Result, Stream } from "effect";
import type { DbCommandInput, SqlCommandDeps } from "../src/command-types.ts";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";
import { sqlitePayloadFixture } from "./support/sqlite-payload.ts";

let outside = "";
beforeEach(async () => {
  outside = await realpath(await mkdtemp(join(tmpdir(), "lando-export-outside-")));
});
afterEach(async () => {
  cleanupSqlTestDeps();
  await rm(outside, { recursive: true, force: true });
});

const run = (deps: SqlCommandDeps, input: DbCommandInput, scope?: HostFileScope) =>
  Effect.runPromise(
    executeDbCommand(deps, input).pipe(
      Effect.scoped,
      Effect.provideService(HostFileScope, scope),
      Effect.result,
    ),
  );

/** A server and a SQLite app, and whether either has started its export. */
const apps = {
  server: async () => {
    const { root, deps, reads } = makeSqlTestDeps({ password: "secret" });
    return { root, deps, started: () => reads().length > 0 };
  },
  "SQL Server": async () => {
    const { root, deps, execs } = makeSqlTestDeps({ password: "secret", type: "mssql:2022" });
    return { root, deps, started: () => execs().length > 0 };
  },
  SQLite: async () => {
    const { root, deps, commands } = await sqlitePayloadFixture();
    return { root, deps, started: () => commands.length > 0 };
  },
} as const;

test.each(["dump.sql", "dump.sql.gz"])(
  "the real data mover exports to %s outside the app root, directly and through a linked folder",
  async (name) => {
    const { deps, harness, mover } = await makeRetentionTestDeps(undefined, {
      execStream: () =>
        Stream.make({ kind: "stdout", chunk: new TextEncoder().encode("select 1;\n") }, { exitCode: 0 }),
    });
    const real = {
      ...deps,
      read: mover.read,
      transfer: (spec: Parameters<typeof mover.transfer>[0]) => Effect.scoped(mover.transfer(spec)),
    };
    await symlink(outside, join(harness.root, "linked"), "junction");
    for (const file of [join(outside, name), join(harness.root, "linked", `linked-${name}`)]) {
      const result = await run(real, { action: "export", file });
      const written = await readFile(file);
      expect(result).toMatchObject({ success: { file, accelerated: false, sizeBytes: written.length } });
      const plain = name.endsWith(".gz") ? Bun.gunzipSync(written) : written;
      expect(new TextDecoder().decode(plain)).toBe("select 1;\n");
    }
    expect((await readdir(outside)).sort()).toEqual([name, `linked-${name}`].sort());
  },
);

test.each(["server", "SQL Server", "SQLite"] as const)(
  "a %s export for a project step is refused when a link takes its folder outside",
  async (kind) => {
    const { root, deps, started } = await apps[kind]();
    await symlink(outside, join(root, "dumps"), "junction");
    for (const name of ["dump.sql", "dump.sql.gz"]) {
      const file = join(root, "dumps", name);
      expect(await run(deps, { action: "export", file }, { root })).toMatchObject({
        failure: {
          _tag: "DataTransferError",
          operation: "persist",
          message: `${file} now leads to ${join(outside, name)}, which this project has no approval to write.`,
        },
      });
    }
    // SQLite copies its database to private scratch first, which reaches no host path the project names.
    if (kind !== "SQLite") expect(started()).toBe(false);
    expect(await readdir(outside)).toEqual([]);
  },
);

test.each(["server", "SQLite"] as const)("a %s export refuses a link before it starts", async (kind) => {
  const { root, deps, started } = await apps[kind]();
  const target = join(outside, "keep.sql");
  await writeFile(target, "keep");
  const file = join(root, "link.sql");
  await symlink(target, file);
  expect(await run(deps, { action: "export", file })).toMatchObject({
    failure: {
      _tag: "CommandInputValidationError",
      message: expect.stringContaining(target),
      remediation: expect.stringContaining(target),
    },
  });
  expect(started()).toBe(false);
  expect(await readFile(target, "utf8")).toBe("keep");
});

test.each([
  ["server", "dump.sql"],
  ["server", "deep/er/dump.sql.gz"],
  ["SQLite", "dump.sql"],
] as const)("a %s export to %s under a folder link that leads nowhere names the link", async (kind, name) => {
  const { root, deps, started } = await apps[kind]();
  const target = join(outside, "missing");
  const link = join(await realpath(root), "dumps");
  await symlink(target, link, "junction");
  for (const scope of [undefined, { root }]) {
    expect(await run(deps, { action: "export", file: join(link, name) }, scope)).toMatchObject({
      failure: {
        _tag: "CommandInputValidationError",
        message: `Export folder ${link} is a link to ${target}, which does not exist.`,
        remediation: expect.stringContaining(`Create ${target}`),
      },
    });
  }
  expect(started()).toBe(false);
  expect(await readdir(outside)).toEqual([]);
});

test.skipIf(process.platform === "win32").each([
  ["server", "dump.sql"],
  ["server", "dump.sql.gz"],
  ["SQL Server", "dump.bak"],
  ["SQLite", "dump.sql"],
  ["SQLite", "dump.db.zst"],
] as const)("a new %s dump at %s is private, and a replaced one keeps its access", async (kind, name) => {
  const { deps } = await apps[kind]();
  const file = join(outside, name);
  const mode = async () => (await stat(file)).mode & 0o777;
  expect(Result.isSuccess(await run(deps, { action: "export", file }))).toBe(true);
  expect(await mode()).toBe(0o600);
  await chmod(file, 0o644);
  expect(Result.isSuccess(await run(deps, { action: "export", file }))).toBe(true);
  expect(await mode()).toBe(0o644);
});

test
  .skipIf(process.getuid?.() === 0 || process.platform === "win32")
  .each(["server", "SQL Server", "SQLite"] as const)(
  "a %s export into a folder it cannot write names that failure",
  async (kind) => {
    const { deps, started } = await apps[kind]();
    const locked = join(outside, "locked");
    await mkdir(locked, { mode: 0o555 });
    const file = join(locked, "dump.sql.gz");
    expect(await run(deps, { action: "export", file })).toMatchObject({
      failure: {
        _tag: "DataTransferError",
        operation: "persist",
        cause: { _tag: "FileIoError", path: file, reason: "permission-denied" },
      },
    });
    if (kind !== "SQLite") expect(started()).toBe(false);
  },
);

test("a failing codec keeps its identity in a SQLite export", async () => {
  const { deps } = await apps.SQLite();
  const codec = globalThis.CompressionStream;
  globalThis.CompressionStream = class extends codec {
    constructor(...args: ConstructorParameters<typeof codec>) {
      super(...args);
      throw new Error("native codec failed");
    }
  };
  try {
    const file = join(outside, "dump.sql.gz");
    expect(await run(deps, { action: "export", file })).toMatchObject({
      failure: { _tag: "SqlDumpCompressionError", operation: "compress", path: file },
    });
  } finally {
    globalThis.CompressionStream = codec;
  }
  expect(await readdir(outside)).toEqual([]);
});
