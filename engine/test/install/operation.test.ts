import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { landoExecutableName } from "@lando/paths/executable";
import { Effect } from "effect";
import { install } from "../../src/install/operation";
import * as BunProcessRunner from "../../src/services/process-runner";
import { CORE_VERSION } from "../../src/version";

const executableName = landoExecutableName(process.platform);

const posix = test.skipIf(process.platform === "win32");

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-install-operation-"));
  const roots = { data: join(root, "data"), cache: join(root, "cache"), config: join(root, "config") };
  const executable = join(root, "download");
  await writeFile(executable, `#!/bin/sh\nprintf '${CORE_VERSION}\\n'\n`);
  return {
    root,
    roots,
    install: (directory?: string, platform: NodeJS.Platform = process.platform) =>
      Effect.runPromise(
        install({
          cwd: root,
          env: {
            HOME: root,
            LANDO_USER_DATA_ROOT: roots.data,
            LANDO_USER_CACHE_ROOT: roots.cache,
            LANDO_USER_CONF_ROOT: roots.config,
          },
          platform,
          executable,
          allowDowngrade: false,
          ...(directory === undefined ? {} : { directory }),
        }).pipe(Effect.provide(BunProcessRunner.layer)),
      ),
    async [Symbol.asyncDispose]() {
      await rm(root, { recursive: true, force: true });
    },
  };
};

test.each(["data", "data/tools", "data/bin/nested", "cache/bin", "config/bin", "alias/tools"])(
  "refuses to install in %s, which uninstall deletes",
  async (directory) => {
    await using f = await fixture();
    await mkdir(f.roots.data);
    await symlink(f.roots.data, join(f.root, "alias"), "junction");
    await expect(f.install(directory)).rejects.toMatchObject({
      _tag: "UpdatePermissionError",
      path: join(f.root, directory),
      remediation: expect.stringContaining(join(f.roots.data, "bin")),
    });
    expect(await readdir(f.roots.data)).toEqual([]);
  },
);

posix.each(["data/bin", "alias/bin", "data-tools"])("installs in %s when asked", async (directory) => {
  await using f = await fixture();
  await mkdir(f.roots.data);
  await symlink(f.roots.data, join(f.root, "alias"));
  const path = join(f.root, directory, executableName);
  expect(await f.install(directory)).toMatchObject({ status: "installed", path });
  expect(await Bun.file(path).exists()).toBe(true);
});

posix("ignores letter case on macOS before Lando's directories exist", async () => {
  await using f = await fixture();
  await expect(f.install("DATA/tools", "darwin")).rejects.toMatchObject({ _tag: "UpdatePermissionError" });
  expect(await f.install("DATA/Bin", "darwin")).toMatchObject({ status: "installed" });
});

test("refuses a directory that would break the PATH list", async () => {
  await using f = await fixture();
  const directory = `tools${delimiter}more`;
  await expect(f.install(directory)).rejects.toMatchObject({ _tag: "PathEnvironmentError" });
  expect(await Bun.file(join(f.root, directory, executableName)).exists()).toBe(false);
});

test("says what is wrong with an unreadable install record", async () => {
  await using f = await fixture();
  const record = join(f.roots.data, "install", "record.json");
  await mkdir(dirname(record), { recursive: true });
  await writeFile(record, "{");
  await expect(f.install()).rejects.toMatchObject({
    _tag: "UpdatePermissionError",
    path: record,
    message: "Install record is not valid JSON.",
  });
});
