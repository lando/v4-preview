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

const roots: string[] = [];
const makeInstall = async (executable?: string) => {
  const userDataRoot = await mkdtemp(join(tmpdir(), "lando-mutagen-daemon-"));
  roots.push(userDataRoot);
  const paths = makeLandoPaths({ userDataRoot, platform: "linux" });
  const binary = join(paths.binDir, "mutagen");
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

const teardown = ({ paths }: Awaited<ReturnType<typeof makeInstall>>, host: MutagenDaemonHost) =>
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
        platform: "linux",
        stateStore: makeTestStateStore().service,
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
      },
    ),
  );

const refuse = Effect.die("no process may start");

test("starts no process when Mutagen is not installed, or when nothing runs it", async () => {
  const host = { ...mutagenDaemonHost, requestStop: () => refuse, processId: () => refuse };

  expect(await teardown(await makeInstall(), host)).toEqual({ terminated: false });
  expect(await teardown(await makeInstall(process.execPath), host)).toEqual({ terminated: false });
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

  expect(result).toEqual({ terminated: true });
  expect(requests).toEqual(Array(3).fill([install.binary, install.paths.fileSyncSessionsDir]));
});

test("reports the process of a daemon that does not stop", async () => {
  const result = await teardown(await makeInstall(process.execPath), {
    inUse: () => Effect.succeed(true),
    requestStop: () => Effect.void,
    processId: () => Effect.succeed(4242),
  });

  expect(result).toEqual({ terminated: false, pid: 4242, unstopped: "@lando/file-sync-mutagen" });
});

test.skipIf(process.platform !== "linux")("sees a process that runs the installed binary", async () => {
  const install = await makeInstall("/bin/sleep");
  const child = Bun.spawn([install.binary, "60"]);
  try {
    const result = await teardown(install, {
      ...mutagenDaemonHost,
      requestStop: () =>
        Effect.promise(async () => {
          child.kill();
          await child.exited;
        }),
    });
    expect(result).toEqual({ terminated: true });
  } finally {
    child.kill();
  }
});
