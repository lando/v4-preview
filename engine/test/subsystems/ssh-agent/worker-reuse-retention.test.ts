import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { retainWorkerSession } from "../../../src/subsystems/detached-worker/retention.ts";
import { startDetachedAgentRelayWorker } from "../../../src/subsystems/ssh-agent/detached-worker.ts";
import {
  readAgentRelayWorkerRecord,
  withAgentRelayWorkerLock,
} from "../../../src/subsystems/ssh-agent/worker-state.ts";
import { relayHarness } from "./reuse-harness.ts";

test.each(["ssh", "gpg"] as const)(
  "reusing a retained %s session does not take ownership of its cleanup",
  async (kind) => {
    const { cleanup, options, state, sessionPaths } = await relayHarness(kind, "volume-relay");
    try {
      await Effect.runPromise(startDetachedAgentRelayWorker(options));
      const original = await Effect.runPromise(startDetachedAgentRelayWorker(options));
      const readRecord = readAgentRelayWorkerRecord(options.app, options);
      await Effect.runPromise(
        withAgentRelayWorkerLock(options.app, options, (claim) =>
          retainWorkerSession(claim, options.privateFileAccess, readRecord),
        ),
      );
      const record = await readFile(sessionPaths.recordPath, "utf8");
      const reused = await Effect.runPromise(startDetachedAgentRelayWorker(options));
      expect(reused.sessionId).toBe(original.sessionId);
      await reused.close();
      expect(state).toMatchObject({ spawned: 1, alive: true, terminated: 0 });
      expect(await readFile(sessionPaths.recordPath, "utf8")).toBe(record);
      expect((await stat(join(sessionPaths.socketDir, options.socketName))).isSocket()).toBe(true);
      await original.close();
      expect(state).toMatchObject({ alive: false, terminated: 1 });
      expect(await Effect.runPromise(readRecord)).toBeUndefined();
    } finally {
      await cleanup();
    }
  },
);
