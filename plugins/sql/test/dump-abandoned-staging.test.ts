import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { prepareDumpFile } from "../src/dump-file.ts";

const access = { enforce: async () => undefined, verify: async () => undefined };

/** Another process staging a dump from stdin; it reports once bytes are on disk, then waits. */
const importInChild = async (stagingDir: string) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { Effect, Stream } from "effect";
        import { prepareDumpFile } from ${JSON.stringify(import.meta.resolve("../src/dump-file.ts"))};
        const noop = async () => {};
        await Effect.runPromise(Effect.scoped(prepareDumpFile({
          file: "-",
          stagingDir: process.env.STAGE,
          stdin: Stream.make(new TextEncoder().encode("select 1;")),
          privateFileAccess: { enforce: noop, verify: noop },
        }).pipe(
          Effect.andThen(Effect.sync(() => console.log("ready"))),
          Effect.andThen(Effect.sleep("1 minute")),
        )));
      `,
    ],
    { cwd: import.meta.dir, env: { ...process.env, STAGE: stagingDir }, stdout: "pipe", stderr: "inherit" },
  );
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("ready\n");
  return async () => {
    child.kill("SIGKILL");
    await child.exited;
  };
};

test("the next import removes a killed import's dump and keeps a running one's", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-sql-abandoned-"));
  const stagingDir = join(root, "stage");
  const importDump = Effect.scoped(
    prepareDumpFile({
      file: "-",
      stagingDir,
      stdin: Stream.make(new TextEncoder().encode("select 2;")),
      privateFileAccess: access,
    }).pipe(Effect.flatMap(({ path }) => Effect.promise(() => readFile(path, "utf8")))),
  );
  const killLive = await importInChild(stagingDir);
  try {
    const live = (await readdir(stagingDir)).sort();
    const killOther = await importInChild(stagingDir);
    await killOther();
    expect((await readdir(stagingDir)).length).toBeGreaterThan(live.length);

    expect(await Effect.runPromise(importDump)).toBe("select 2;");
    expect((await readdir(stagingDir)).sort()).toEqual(live);

    await killLive();
    await Effect.runPromise(importDump);
    expect(await readdir(stagingDir)).toEqual([]);
  } finally {
    await killLive();
    await rm(root, { recursive: true, force: true });
  }
});
