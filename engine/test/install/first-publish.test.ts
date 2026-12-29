import { expect, test } from "bun:test";
import { chmod, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { readInstallRecord } from "../../src/install/record";
import { replaceExecutable } from "../../src/install/replace-executable";
import { build, fixture } from "./fixtures/replacement";

const posix = test.skipIf(process.platform === "win32");

posix.each([false, true])("keeps the losing root's original record (existing: %s)", async (existing) => {
  await using loser = await fixture();
  await using winner = await fixture();
  if (existing) {
    await loser.install(0);
    await unlink(loser.live);
  }
  const before = await loser.run(readInstallRecord(loser.location.recordFile));
  const source = join(loser.root, "candidate");
  await writeFile(source, build(1));
  const competingInstall = loser.run(
    Effect.gen(function* () {
      const runner = yield* ProcessRunner;
      return yield* replaceExecutable(loser.location, {
        kind: "install",
        defaultDirectory: winner.directory,
        directory: winner.directory,
        source,
        version: "4.0.1",
        allowDowngrade: false,
      }).pipe(
        Effect.provideService(ProcessRunner, {
          ...runner,
          run: (input) => runner.run(input).pipe(Effect.tap(() => Effect.promise(() => winner.install(2)))),
        }),
      );
    }),
  );

  await expect(competingInstall).rejects.toMatchObject({ _tag: "UpdatePermissionError" });
  expect(await winner.version()).toBe("4.0.2");
  expect(await loser.run(readInstallRecord(loser.location.recordFile))).toEqual(before);
});

posix.each([false, true])(
  "repairs a nonprivate workspace only if empty (populated: %s)",
  async (populated) => {
    await using f = await fixture();
    await mkdir(f.directory);
    await mkdir(f.workspace);
    await chmod(f.workspace, 0o755);
    const foreign = join(f.workspace, "foreign");
    if (populated) {
      await writeFile(foreign, "untouched");
      await expect(f.install(1)).rejects.toMatchObject({ _tag: "UpdatePermissionError" });
      expect(await Bun.file(foreign).text()).toBe("untouched");
      expect(await Bun.file(f.live).exists()).toBe(false);
    } else {
      await f.install(1);
      expect(await f.version()).toBe("4.0.1");
      expect((await stat(f.workspace)).mode & 0o777).toBe(0o700);
    }
  },
);

posix.each([
  ["unsupported", 0, build(1)],
  ["foreign", 2, new TextEncoder().encode("foreign")],
  ["denied", 2, undefined],
] as const)(
  "publishes without a hard link only for an absent destination and unsupported links (%s)",
  async (scenario, exit, bytes) => {
    await using f = await fixture();
    await writeFile(join(f.root, "candidate"), build(1));
    const worker = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/publish-without-hardlinks.ts"), f.root, scenario],
      { env: process.env, stderr: "inherit" },
    );

    expect(await worker.exited).toBe(exit);
    const live = Bun.file(f.live);
    expect((await live.exists()) ? await live.bytes() : undefined).toEqual(bytes);
    expect(await Bun.file(f.location.recordFile).exists()).toBe(exit === 0);
  },
);
