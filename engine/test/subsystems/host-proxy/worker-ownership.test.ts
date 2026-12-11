import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { terminateOwnedHostProxyWorkersInRoot } from "../../../src/subsystems/host-proxy/worker-ownership.ts";
import { withAgentRelayWorkerLock } from "../../../src/subsystems/ssh-agent/worker-state.ts";

for (const state of ["absent", "untrusted"] as const) {
  test(`root sweep locks before inspecting and removing ${state} worker state`, async () => {
    // Given a disposable run directory with no trusted worker record.
    const root = await mkdtemp(join(tmpdir(), "lando-worker-sweep-"));
    const runDir = makeLandoPaths({ userDataRoot: root }).hostProxyRunDir("demo", root);
    const recordPath = join(runDir, "worker.json");
    await mkdir(runDir, { recursive: true });
    if (state === "untrusted") await writeFile(recordPath, "{}", { mode: 0o644 });
    try {
      // When sweeping, reject untrusted records under the worker lock.
      await Effect.runPromise(terminateOwnedHostProxyWorkersInRoot(root));
      // Then cleanup removed the entry and released the lock.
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
    await mkdir(runDir, { recursive: true });
    try {
      // When host-proxy cleanup encounters that shared-root entry.
      await Effect.runPromise(
        withAgentRelayWorkerLock(app, { paths: { userDataRoot: root }, kind }, () =>
          terminateOwnedHostProxyWorkersInRoot(root),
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
    await Effect.runPromise(terminateOwnedHostProxyWorkersInRoot(root, {}));
    // Then tunnel state remains available to its owner.
    expect(await readdir(paths.hostProxyRunRoot)).toEqual(["tunnels"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
