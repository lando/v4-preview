import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { AppRef } from "@lando/sdk/schema";
import { Effect } from "effect";
import { workerSessionLifetime } from "../detached-worker/lifecycle.ts";
import { isWorkerSessionRetained } from "../detached-worker/retention.ts";
import { isOwnerOnlyRecordFile } from "../detached-worker/state-file.ts";
import type { AgentRelaySession } from "./session.ts";
import { sshAgentSessionPaths } from "./session.ts";
import { AGENT_RELAY_WORKER_PROTOCOL_VERSION, identifyAgentRelayWorker } from "./worker-protocol.ts";
import {
  type TerminateAgentRelayWorkerOptions,
  agentRelayWorkerProcessAlive,
  disposeAgentRelayWorker,
  readAgentRelayWorkerRecord,
  registerAgentRelayControlToken,
  withAgentRelayWorkerLock,
} from "./worker-state.ts";

export const reuseAgentRelayWorker = Effect.fnUntraced(
  function* (
    app: Pick<AppRef, "id" | "root">,
    options: TerminateAgentRelayWorkerOptions,
    configDigest: string,
  ) {
    const record = yield* readAgentRelayWorkerRecord(app, options);
    if (record === undefined) return undefined;
    yield* registerAgentRelayControlToken(record.controlToken);
    const { recordPath } = sshAgentSessionPaths(app, options.paths, options.kind);
    if (!(yield* isOwnerOnlyRecordFile(recordPath, options.privateFileAccess))) return undefined;
    if (
      record.appId !== app.id ||
      record.appRoot !== app.root ||
      record.kind !== options.kind ||
      record.providerId === undefined ||
      record.configDigest !== configDigest
    )
      return undefined;
    if (!(yield* Effect.try(() => (options.isAlive ?? agentRelayWorkerProcessAlive)(record.pid))))
      return undefined;
    const identity = yield* Effect.tryPromise(() => (options.identify ?? identifyAgentRelayWorker)(record));
    if (
      identity.appId !== app.id ||
      identity.appRoot !== app.root ||
      identity.kind !== options.kind ||
      identity.sessionId !== record.sessionId ||
      identity.pid !== record.pid ||
      identity.protocolVersion !== AGENT_RELAY_WORKER_PROTOCOL_VERSION ||
      identity.configDigest !== configDigest
    )
      return undefined;
    switch (record.mount._tag) {
      case "bind-directory": {
        const endpoint = join(record.mount.directory, record.socketName);
        const metadata = yield* Effect.tryPromise(() => lstat(endpoint));
        if (!metadata.isSocket() || metadata.uid !== process.getuid?.()) return undefined;
        break;
      }
      case "volume":
        break;
      default:
        return record.mount satisfies never;
    }
    // The caller holds the claim: a borrow after retention must not inherit the earlier owner's close.
    const retained = yield* isWorkerSessionRetained(recordPath, record);
    return {
      appId: record.appId,
      sessionId: record.sessionId,
      kind: record.kind,
      socketName: record.socketName,
      mount: record.mount,
      ...workerSessionLifetime(() => {
        if (retained) return Promise.resolve();
        return Effect.runPromise(
          withAgentRelayWorkerLock(
            app,
            options,
            Effect.fnUntraced(function* (claim) {
              const current = yield* readAgentRelayWorkerRecord(app, options);
              if (current?.sessionId !== record.sessionId || current.pid !== record.pid) return;
              yield* disposeAgentRelayWorker(claim, app, options, "stop");
            }),
          ),
        );
      }),
    } satisfies AgentRelaySession;
  },
  Effect.catch(() => Effect.succeed(undefined)),
);
