import { expect, test } from "bun:test";
import { chmod, mkdir, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { inspectOwnedExecutable } from "../../src/install/owned-executable";
import { readInstallRecord } from "../../src/install/record";
import { replaceExecutable } from "../../src/install/replace-executable";
import { uninstall } from "../../src/operations/uninstall";
import { recordInstalledPlugin } from "../../src/plugins/installed-registry";
import { build, fixture } from "./fixtures/replacement";

const posix = test.skipIf(process.platform === "win32");

posix(
  "replaces in place, preserves mode and a foreign sibling, and rolls back in both directions",
  async () => {
    await using f = await fixture();
    expect(await f.install(1)).toMatchObject({ status: "installed", version: "4.0.1" });
    expect(await f.install(1)).toMatchObject({ status: "unchanged", version: "4.0.1" });
    await chmod(f.live, 0o700);
    await writeFile(`${f.live}.bak`, "foreign");
    expect(await f.run(f.update(2))).toMatchObject({
      status: "updated",
      fromVersion: "4.0.1",
      version: "4.0.2",
    });
    expect(await f.version()).toBe("4.0.2");
    expect((await stat(f.live)).mode & 0o777).toBe(0o700);
    expect(await Bun.file(`${f.live}.bak`).text()).toBe("foreign");

    const before = [
      await Bun.file(f.location.recordFile).text(),
      await readdir(f.workspace),
      await readdir(dirname(f.location.recordFile)),
    ];
    expect(await f.rollback(true)).toMatchObject({ status: "available", version: "4.0.1" });
    expect(await f.version()).toBe("4.0.2");
    expect([
      await Bun.file(f.location.recordFile).text(),
      await readdir(f.workspace),
      await readdir(dirname(f.location.recordFile)),
    ]).toEqual(before);

    expect((await f.rollback()).version).toBe("4.0.1");
    expect(await f.version()).toBe("4.0.1");
    expect((await f.rollback()).version).toBe("4.0.2");
    expect(await f.version()).toBe("4.0.2");
  },
);

posix("refuses downgrades and a second directory without discarding the previous build", async () => {
  await using f = await fixture();
  await f.install(2);
  await expect(f.install(1)).rejects.toMatchObject({ _tag: "UpdateDowngradeError" });
  await expect(f.install(3, false, join(f.root, "other"))).rejects.toMatchObject({
    _tag: "InstallOwnershipError",
    reason: "path-mismatch",
  });
  expect(await f.version()).toBe("4.0.2");
  expect((await f.install(1, true)).version).toBe("4.0.1");
  expect((await f.rollback()).version).toBe("4.0.2");
});

test.skipIf(process.platform === "win32").each(["file", "symlink"])(
  "does not adopt a foreign destination %s",
  async (kind) => {
    await using f = await fixture();
    await mkdir(f.directory);
    const foreign = kind === "file" ? f.live : join(f.root, "legacy");
    await writeFile(foreign, "legacy");
    if (kind === "symlink") await symlink(foreign, f.live);
    await expect(f.install(1)).rejects.toMatchObject({ _tag: "InstallOwnershipError" });
    expect(await Bun.file(f.live).text()).toBe("legacy");
    expect(await Bun.file(f.location.recordFile).exists()).toBe(false);
  },
);

posix("leaves a foreign file swapped in after staging untouched", async () => {
  await using f = await fixture();
  await f.install(1);
  const operation = Effect.gen(function* () {
    const runner = yield* ProcessRunner;
    return yield* f.update(2).pipe(
      Effect.provideService(ProcessRunner, {
        ...runner,
        run: (input) =>
          runner.run(input).pipe(
            Effect.tap(() =>
              Effect.promise(async () => {
                await rename(f.live, join(f.root, "displaced"));
                await writeFile(f.live, build(7), { mode: 0o755 });
              }),
            ),
          ),
      }),
    );
  });
  await expect(f.run(operation)).rejects.toMatchObject({ _tag: "InstallOwnershipError" });
  expect(await f.version()).toBe("4.0.7");
});

posix("a newer update wins even when a stale update has already begun", async () => {
  await using f = await fixture();
  await f.install(1);
  const high = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const newer = f.run(
    Effect.gen(function* () {
      const runner = yield* ProcessRunner;
      return yield* f.update(3).pipe(
        Effect.provideService(ProcessRunner, {
          ...runner,
          run: (input) =>
            runner.run(input).pipe(
              Effect.tap(() =>
                Effect.promise(() => {
                  high.resolve();
                  return release.promise;
                }),
              ),
            ),
        }),
      );
    }),
  );
  await high.promise;
  const older = f.run(f.update(2));
  release.resolve();
  expect(await newer).toMatchObject({ status: "updated", version: "4.0.3" });
  expect(await older).toMatchObject({ status: "unchanged", version: "4.0.3" });
  expect(await f.version()).toBe("4.0.3");
  expect(await readdir(f.workspace)).toHaveLength(1);
});

posix("refuses rollback against a plugin manifest that requires the current core", async () => {
  await using f = await fixture();
  await f.install(1);
  await f.install(2);
  const plugin = join(f.location.pluginsRoot, "fixture", "1.0.0");
  await mkdir(plugin, { recursive: true });
  await writeFile(join(plugin, "index.js"), "throw new Error('plugin code must not run');");
  await writeFile(
    join(plugin, "package.json"),
    JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      landoPlugin: {
        name: "fixture",
        version: "1.0.0",
        api: 4,
        entry: "index.js",
        requires: { "@lando/core": ">=4.0.2" },
      },
    }),
  );
  await recordInstalledPlugin(f.location.pluginsRoot, { name: "fixture", version: "1.0.0", path: plugin });
  for (const dryRun of [true, false]) {
    await expect(f.rollback(dryRun)).rejects.toMatchObject({ _tag: "UpdatePermissionError" });
  }
  expect(await f.version()).toBe("4.0.2");
});

posix("restores the runnable previous binary after a real launch probe failure", async () => {
  await using f = await fixture();
  await f.install(1);
  const candidate = new TextEncoder().encode(`#!/bin/sh
case "$0" in
  */.lando-install/*) printf '4.0.2\\n' ;;
  *) exit 3 ;;
esac
`);
  await expect(
    f.run(replaceExecutable(f.location, { kind: "update", version: "4.0.2", bytes: candidate })),
  ).rejects.toMatchObject({ _tag: "UpdateLaunchProbeError" });
  expect(await f.version()).toBe("4.0.1");
  expect(inspectOwnedExecutable(f.location)).toMatchObject({ success: { build: { version: "4.0.1" } } });
  expect(
    (await Effect.runPromise(readInstallRecord(f.location.recordFile)))?.data.executable.builds,
  ).toHaveLength(2);
  expect((await f.run(f.update(3))).version).toBe("4.0.3");
});

posix("refuses a staged executable that reports a different version before authorizing it", async () => {
  await using f = await fixture();
  await f.install(1);
  const before = await Bun.file(f.location.recordFile).text();
  const candidate = { kind: "update", version: "4.0.2", bytes: build(7) } as const;
  await expect(f.run(replaceExecutable(f.location, candidate))).rejects.toMatchObject({
    _tag: "UpdateLaunchProbeError",
  });
  expect(await Bun.file(f.location.recordFile).text()).toBe(before);
  expect(await f.version()).toBe("4.0.1");
});

test.skipIf(process.platform === "win32").each([
  ["stage", "4.0.1", "4.0.0"],
  ["record", "4.0.1", "4.0.0"],
  ["backup", "4.0.1", "4.0.0"],
  ["rename", "4.0.2", "4.0.1"],
  ["prune", "4.0.2", "4.0.1"],
])(
  "SIGKILL at %s leaves a runnable installation every lifecycle command recognizes",
  async (boundary, runnable, previous) => {
    await using f = await fixture();
    await f.install(0);
    await f.install(1);
    const worker = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/interrupt-replacement.ts"), f.root, boundary],
      {
        env: process.env,
        stderr: "inherit",
      },
    );
    await worker.exited;
    expect(worker.signalCode).toBe("SIGKILL");
    expect(await f.version()).toBe(runnable);
    expect(inspectOwnedExecutable(f.location)).toMatchObject({ success: { build: { version: runnable } } });
    expect((await f.rollback()).version).toBe(previous);
    expect((await f.run(f.update(3))).status).toBe("updated");
    expect((await f.install(4)).status).toBe("updated");
    expect(await f.version()).toBe("4.0.4");
    const outcome = await Effect.runPromise(
      uninstall({
        yes: true,
        keepData: true,
        userDataRoot: f.root,
        userCacheRoot: join(f.root, "cache"),
        userConfRoot: join(f.root, "conf"),
        shellProfilePath: join(f.root, ".profile"),
      }).pipe(Effect.provide(PrivateFileAccessService.layer)),
    );
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({ id: "installed-binary", outcome: "completed" }),
    );
    expect(await Bun.file(f.live).exists()).toBe(false);
    expect(await readdir(f.directory)).toEqual([]);
  },
);
