import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { peekAdvisoryLockRecord } from "@lando/state-store/lock";
import { Effect } from "effect";
import { UninstallProtectedPathError } from "../../../src/operations/uninstall-protected-paths.ts";
import { ensureHostProxyContainerDirectory } from "../../../src/subsystems/host-proxy/run-directory.ts";
import { terminateOwnedHostProxyWorkersInRoot } from "../../../src/subsystems/host-proxy/worker-ownership.ts";
import { withAgentRelayWorkerLock } from "../../../src/subsystems/ssh-agent/worker-state.ts";

for (const state of ["absent", "untrusted"] as const) {
  test(`root sweep locks before inspecting and removing ${state} worker state`, async () => {
    // Given a disposable run directory with no trusted worker record.
    const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
    const runDir = makeLandoPaths({ userDataRoot: root }).hostProxyRunDir("demo", root);
    const recordPath = join(runDir, "worker.json");
    await mkdir(runDir, { recursive: true });
    if (state === "untrusted") await writeFile(recordPath, "{}", { mode: 0o600 });
    const enforced: string[] = [];
    const observedOwners: number[] = [];
    try {
      // When sweeping, reject untrusted records only after observing their lock.
      await Effect.runPromise(
        terminateOwnedHostProxyWorkersInRoot(root, {
          privateFileAccess: {
            enforce: async (path) => {
              enforced.push(path);
            },
            verify: async (path) => {
              if (path !== recordPath) return;
              for (const lockPath of enforced) {
                const record = await peekAdvisoryLockRecord(lockPath);
                if (record !== null) observedOwners.push(record.pid);
              }
              if (state === "untrusted") throw new Error("Untrusted worker record");
            },
          },
        }),
      );
      // Then inspection held a durable lock and cleanup released it.
      expect(observedOwners).toEqual([process.pid]);
      expect(enforced).toHaveLength(1);
      const lockPath = enforced[0];
      if (lockPath === undefined) throw new TypeError("Missing worker lock path");
      expect(dirname(lockPath)).toBe(join(root, "operation-locks"));
      const sentinel = Bun.file(lockPath);
      expect(await sentinel.exists()).toBe(process.platform === "win32");
      if (process.platform === "win32") expect(await sentinel.text()).toBe("");
      expect(await readdir(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const kind of ["ssh", "gpg"] as const) {
  test(`host-proxy sweep leaves an in-flight ${kind} relay directory to its owner`, async () => {
    // Given a relay holding its own lock before publishing its worker record.
    const root = await mkdtemp(join(tmpdir(), "lando-agent-sweep-"));
    const paths = makeLandoPaths({ userDataRoot: root });
    const app = { id: "demo", root: AbsolutePath.make(root) };
    const runDir = paths.agentRelayRunDir(kind, app.id, app.root);
    const privateFileAccess = { enforce: async () => undefined, verify: async () => undefined };
    await mkdir(runDir, { recursive: true });
    try {
      // When host-proxy cleanup encounters that shared-root entry.
      await Effect.runPromise(
        withAgentRelayWorkerLock(app, { paths: { userDataRoot: root }, kind, privateFileAccess }, () =>
          terminateOwnedHostProxyWorkersInRoot(root, { privateFileAccess }),
        ),
      );
      // Then the relay's unpublished state directory remains intact.
      expect(await readdir(paths.hostProxyRunRoot)).toEqual([
        runDir.slice(paths.hostProxyRunRoot.length + 1),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("host-proxy sweep leaves the tunnel run directory to its owner", async () => {
  // Given tunnel state under the shared run root without a host-proxy record.
  const root = await mkdtemp(join(tmpdir(), "lando-tunnel-sweep-"));
  const paths = makeLandoPaths({ userDataRoot: root });
  await mkdir(paths.tunnelRunDir, { recursive: true });
  try {
    // When sweeping host-proxy workers.
    await Effect.runPromise(
      terminateOwnedHostProxyWorkersInRoot(root, {
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
      }),
    );
    // Then tunnel state remains available to its owner.
    expect(await readdir(paths.hostProxyRunRoot)).toEqual(["tunnels"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host-proxy sweep reports every failed removal and clears the other worker directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
  const { hostProxyRunRoot } = makeLandoPaths({ userDataRoot: root });
  const denied = join(hostProxyRunRoot, "denied");
  const busy = join(hostProxyRunRoot, "busy");
  const removable = join(hostProxyRunRoot, "removable");
  try {
    for (const directory of [denied, busy, removable]) await mkdir(directory, { recursive: true });

    const failure = await Effect.runPromise(
      terminateOwnedHostProxyWorkersInRoot(root, {
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
        removeDir: async (path) => {
          if (path === denied) throw new Error("EACCES");
          if (path === busy) throw new Error("EBUSY");
          await rm(path, { recursive: true });
        },
      }),
    ).catch((cause: unknown) => cause);

    expect((await readdir(hostProxyRunRoot)).sort()).toEqual(["busy", "denied"]);
    expect(failure).toMatchObject({
      _tag: "HostProxyWorkerSweepError",
      message: expect.stringContaining(`${denied}: EACCES`),
      failures: expect.arrayContaining([
        { path: denied, detail: "EACCES" },
        { path: busy, detail: "EBUSY" },
      ]),
    });
    expect(failure).toMatchObject({ message: expect.stringContaining(`${busy}: EBUSY`) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host-proxy sweep passes on uninstall's refusal to delete a protected path", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
  const refusal = new UninstallProtectedPathError({ message: "Protected.", remediation: "Move it." });
  try {
    await mkdir(join(makeLandoPaths({ userDataRoot: root }).hostProxyRunRoot, "app"), { recursive: true });
    const failure = await Effect.runPromise(
      terminateOwnedHostProxyWorkersInRoot(root, {
        privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
        removeDir: () => Promise.reject(refusal),
      }),
    ).catch((cause: unknown) => cause);
    expect(failure).toBe(refusal);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host-proxy sweep reports when the run root cannot be listed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
  const { hostProxyRunRoot } = makeLandoPaths({ userDataRoot: root });
  try {
    await writeFile(hostProxyRunRoot, "not a directory");

    await expect(
      Effect.runPromise(
        terminateOwnedHostProxyWorkersInRoot(root, {
          privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
        }),
      ),
    ).rejects.toMatchObject({
      _tag: "HostProxyWorkerSweepError",
      failures: [{ path: hostProxyRunRoot, detail: expect.stringContaining("ENOTDIR") }],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "uninstall's remover gets a run directory whose container-facing directory was given back to its owner",
  async () => {
    // Given a run directory whose container-facing directory an earlier Lando left without any access.
    const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
    const runDir = makeLandoPaths({ userDataRoot: root }).hostProxyRunDir("demo", root);
    const containerDir = await ensureHostProxyContainerDirectory(runDir);
    const recordPath = join(runDir, "worker.json");
    await writeFile(recordPath, "{}", { mode: 0o600 });
    await writeFile(join(containerDir, "credentials"), "{}");
    await chmod(containerDir, 0);
    const removed: string[] = [];
    try {
      // When uninstall sweeps workers with its own remover.
      await Effect.runPromise(
        terminateOwnedHostProxyWorkersInRoot(root, {
          privateFileAccess: {
            enforce: async (path) => {
              if (path === runDir) await chmod(containerDir, 0o711);
            },
            verify: async (path) => {
              if (path === recordPath) throw new Error("Untrusted worker record");
            },
          },
          removeDir: async (path) => {
            await rm(path, { recursive: true });
            removed.push(path);
          },
        }),
      );
      // Then that remover could delete it.
      expect(removed).toEqual([runDir]);
      expect(await readdir(dirname(runDir))).toEqual([]);
    } finally {
      await chmod(containerDir, 0o711).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);
