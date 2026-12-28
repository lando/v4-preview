import { expect, test } from "bun:test";
import { readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, fixture } from "./fixtures/replacement";

const posix = test.skipIf(process.platform === "win32");

posix("keeps a runnable rollback without hard links", async () => {
  await using f = await fixture();
  await f.install(1);

  const worker = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/interrupt-replacement.ts"),
      f.root,
      "backup-copy-complete",
    ],
    { env: process.env, stderr: "inherit" },
  );

  expect(await worker.exited).toBe(0);
  expect(await f.version()).toBe("4.0.2");
  expect((await f.rollback()).version).toBe("4.0.1");
  expect(await f.version()).toBe("4.0.1");
});

posix("reconciles an interrupted backup copy without leaving a partial previous build", async () => {
  await using f = await fixture();
  await f.install(0);
  await f.install(1);
  const before = await readdir(f.workspace);
  const worker = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures/interrupt-replacement.ts"), f.root, "backup-copy"],
    { env: process.env, stderr: "inherit" },
  );

  await worker.exited;
  expect(worker.signalCode).toBe("SIGKILL");
  expect(await f.run(f.update(1))).toMatchObject({ status: "unchanged" });
  expect(await readdir(f.workspace)).toEqual(before);
  expect(await f.version()).toBe("4.0.1");
  expect((await f.rollback()).version).toBe("4.0.0");
});

posix(
  "identifies both paths for safe recovery from a corrupt record without adopting the live file",
  async () => {
    await using f = await fixture();
    await f.install(1);
    const { recordFile } = f.location;
    await writeFile(recordFile, "{");

    const refusal = f.install(2);
    await expect(refusal).rejects.toMatchObject({
      _tag: "UpdatePermissionError",
      remediation: expect.stringContaining(recordFile),
    });
    await expect(refusal).rejects.toMatchObject({
      remediation: expect.stringContaining(f.live),
    });
    expect(await Bun.file(recordFile).text()).toBe("{");
    expect(await Bun.file(f.live).bytes()).toEqual(build(1));
    await rename(recordFile, `${recordFile}.corrupt`);
    const recovery = join(f.root, "recovery");
    expect(await f.install(2, false, recovery)).toMatchObject({ path: join(recovery, "lando") });
    expect(await Bun.file(f.live).bytes()).toEqual(build(1));
  },
);
