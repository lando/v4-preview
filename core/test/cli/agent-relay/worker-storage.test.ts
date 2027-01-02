import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { runtimeProviderService } from "@lando/engine/runtime/bootstrap-layer-support";
import { startDetachedAgentRelayWorker } from "@lando/engine/subsystems/ssh-agent/detached-worker";
import { AgentRelayWorkerReady } from "@lando/engine/subsystems/ssh-agent/worker-protocol";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Result, Schema } from "effect";
import { runAgentRelayWorkerProcess } from "../../../src/cli/agent-relay/worker-runtime";

const providerId = ProviderId.make("docker");
const approved = { fingerprint: `podman-storage-v1:${"a".repeat(64)}`, endpoint: "unix:///engine.sock" };
const replacement = { ...approved, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };

test.each(["same store", "different store", "no marker reader", "moves during bridge"] as const)(
  "a detached volume relay with Podman activation approval handles %s",
  async (selection) => {
    const root = await mkdtemp(join(tmpdir(), "relay-storage-"));
    const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make(root) };
    const shutdown = Promise.withResolvers<void>();
    const io = createBufferedRendererIO();
    const ready = Promise.withResolvers<AgentRelayWorkerReady>();
    const created: string[] = [];
    const opened: string[] = [];
    const current = selection === "different store" ? replacement : approved;
    const provider = {
      ...runtimeProviderService,
      id: providerId,
      engineIdentity: current,
      ...(selection === "no marker reader" ? {} : { readEngineIdentity: Effect.succeed(current) }),
      openAgentSocketBridge: Effect.fnUntraced(function* () {
        const connected = selection === "moves during bridge" ? replacement : current;
        opened.push(connected.fingerprint);
        return yield* withTeardownStorage(
          selection === "no marker reader" ? undefined : { providerId, identity: connected },
          Effect.sync(() => {
            created.push(connected.fingerprint);
            return { _tag: "volume" as const, volume: "agent-volume" };
          }),
        );
      }),
    };
    let finished: Promise<void> | undefined;
    let alive = true;
    try {
      const started = await Effect.runPromise(
        Effect.result(
          withTeardownStorage(
            { providerId, identity: approved },
            startDetachedAgentRelayWorker({
              app,
              plan: { id: AppId.make(app.id), provider: providerId },
              paths: { userDataRoot: root },
              delivery: "volume-relay",
              kind: "ssh",
              upstream: { _tag: "unix", path: join(root, "upstream.sock") },
              socketName: "agent.sock",
              privateFileAccess: { enforce: (path) => chmod(path, 0o600), verify: async () => undefined },
              isAlive: () => alive,
              spawnWorker: (spec) => ({
                argv: spec.argv,
                pid: process.pid,
                logPath: join(root, "worker.log"),
                writeStdin: async (payload) => {
                  finished = runAgentRelayWorkerProcess({
                    readInput: async () => payload,
                    until: shutdown.promise,
                    context: {
                      cwd: root,
                      env: {},
                      setExitCode: () => undefined,
                      io: {
                        ...io,
                        writeStdout: (line) => {
                          ready.resolve(
                            Schema.decodeUnknownSync(Schema.fromJsonString(AgentRelayWorkerReady))(line),
                          );
                        },
                      },
                    },
                    runtime: Layer.succeed(
                      RuntimeProviderRegistry,
                      makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) }),
                    ),
                    createRelay: async () => ({
                      address: { _tag: "loopback-tcp", port: 12345 },
                      activeConnections: () => 0,
                      close: async () => undefined,
                    }),
                  }).catch((error: unknown) => ready.reject(error));
                },
                readReady: () => ready.promise,
                terminate: async () => {
                  shutdown.resolve();
                  await finished;
                  alive = false;
                },
              }),
            }),
          ),
        ),
      );
      if (Result.isSuccess(started)) await started.success.close();
      expect(created).toEqual(selection === "same store" ? [approved.fingerprint] : []);
      expect(opened).toEqual(
        selection === "same store"
          ? [approved.fingerprint]
          : selection === "moves during bridge"
            ? [replacement.fingerprint]
            : [],
      );
      expect(started._tag).toBe(selection === "same store" ? "Success" : "Failure");
    } finally {
      shutdown.resolve();
      await finished;
      await rm(root, { recursive: true, force: true });
    }
  },
);
