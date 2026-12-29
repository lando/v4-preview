import { afterEach, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { teardownHostMaintainers } from "@lando/engine/runtime/host-maintenance";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { Duration, Effect } from "effect";
import {
  type MutagenDaemonHost,
  makeMutagenDaemonMaintainer,
  mutagenDaemonHost,
} from "../src/host-maintainer.ts";
import { mutagenHostInstallPath } from "../src/provision.ts";

const roots: string[] = [];
const makeInstall = async (executable?: string, platform: "linux" | "win32" = "linux") => {
  const userDataRoot = await mkdtemp(join(tmpdir(), "lando-mutagen-daemon-"));
  roots.push(userDataRoot);
  const paths = makeLandoPaths({ userDataRoot, platform });
  const binary = mutagenHostInstallPath(paths.binDir, platform);
  if (executable !== undefined) {
    await mkdir(paths.binDir, { recursive: true });
    await copyFile(executable, binary);
    await chmod(binary, 0o755);
  }
  return { paths, binary };
};
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const teardown = (
  { paths }: Awaited<ReturnType<typeof makeInstall>>,
  host: MutagenDaemonHost,
  platform: "linux" | "win32" = "linux",
) =>
  Effect.runPromise(
    teardownHostMaintainers(
      {
        maintainers: [
          {
            ...makeMutagenDaemonMaintainer(host, { maxAttempts: 4, delay: Duration.millis(1) }),
            pluginId: "@lando/file-sync-mutagen",
          },
        ],
      },
      {
        paths,
        platform,
        stateStore: makeTestStateStore().service,
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
      },
    ),
  );

const stopped = { stopped: [{ plugin: "@lando/file-sync-mutagen" }], notStopped: [] };
const refuse = Effect.die("no process may start");

test.skipIf(process.getuid?.() === 0)(
  "a binary that can't be opened for writing isn't proof of a daemon",
  async () => {
    const install = await makeInstall("/bin/sh");
    await chmod(install.binary, 0o555);
    const host = { ...mutagenDaemonHost, requestStop: () => refuse, processId: () => refuse };
    expect(await teardown(install, host)).toEqual({ stopped: [], notStopped: [] });
  },
);

test("starts no process when Mutagen is not installed, or when nothing runs it", async () => {
  const host = { ...mutagenDaemonHost, requestStop: () => refuse, processId: () => refuse };

  expect(await teardown(await makeInstall(), host)).toEqual({ stopped: [], notStopped: [] });
  expect(await teardown(await makeInstall(process.execPath), host)).toEqual({ stopped: [], notStopped: [] });
});

test("asks this data root's daemon to stop and waits until it has exited", async () => {
  const install = await makeInstall(process.execPath);
  const requests: Array<readonly [string, string]> = [];

  const result = await teardown(install, {
    ...mutagenDaemonHost,
    // The daemon outlives the first two stop commands, which report success.
    inUse: () => Effect.sync(() => requests.length < 3),
    requestStop: (binary, dataDir) => Effect.sync(() => void requests.push([binary, dataDir])),
  });

  expect(result).toEqual(stopped);
  expect(requests).toEqual(Array(3).fill([install.binary, install.paths.fileSyncSessionsDir]));
});

test.each([
  {
    name: "with its PID on Windows",
    platform: "win32",
    processId: Effect.succeed(4242),
    found: { pid: 4242 },
  },
  {
    name: "when Windows finds no PID",
    platform: "win32",
    processId: Effect.succeed(undefined),
    found: {},
  },
  { name: "without looking for a PID elsewhere", platform: "linux", processId: refuse, found: {} },
] as const)("reports a daemon that does not stop, $name", async ({ platform, processId, found }) => {
  const install = await makeInstall(process.execPath, platform);
  const result = await teardown(
    install,
    { inUse: () => Effect.succeed(true), requestStop: () => Effect.void, processId: () => processId },
    platform,
  );

  expect(result).toEqual({
    stopped: [],
    notStopped: [{ plugin: "@lando/file-sync-mutagen", executable: install.binary, ...found }],
  });
});

test.skipIf(process.platform !== "linux")("sees a process that runs the installed binary", async () => {
  // Not `/bin/sleep`: Ubuntu's coreutils picks the tool by file name, so a renamed copy exits at once.
  const install = await makeInstall("/bin/sh");
  const child = Bun.spawn([install.binary, "-c", "read _"], { stdin: "pipe" });
  try {
    const result = await teardown(install, {
      ...mutagenDaemonHost,
      requestStop: () =>
        Effect.promise(async () => {
          child.kill();
          await child.exited;
        }),
    });
    expect(result).toEqual(stopped);
  } finally {
    child.kill();
  }
});
