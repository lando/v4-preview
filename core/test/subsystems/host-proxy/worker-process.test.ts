import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDetachedHostProxyWorker as startDetachedHostProxyWorkerWithPrivateFileAccess } from "@lando/engine/subsystems/host-proxy/detached-worker";
import { defaultSpawnWorker as spawnWithPrivateFileAccess } from "@lando/engine/subsystems/host-proxy/worker-process";
import { workerStatePath } from "@lando/engine/subsystems/host-proxy/worker-state";
import { appRootFingerprint } from "@lando/paths";
import { AbsolutePath, AppId, type AppPlan, ProviderId } from "@lando/sdk/schema";
import { Cause, Effect, Option } from "effect";
import "../../../src/runtime/engine-composition.ts";
import { hostProxyWorkerEntry } from "@lando/engine/composition";
import * as WorkerConfig from "@lando/engine/services/config";
import { hostProxyWorkerArgv } from "@lando/engine/subsystems/host-proxy/worker-process";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { ownerOnlyFileAccess } from "../../_support/private-file-access.ts";
import { closedInputWorker } from "./closed-input-worker.ts";

const MEBIBYTE = 1024 * 1024;
const defaultSpawnWorker = (
  spec: Parameters<typeof spawnWithPrivateFileAccess>[0],
  options?: Parameters<typeof spawnWithPrivateFileAccess>[1],
) => spawnWithPrivateFileAccess({ ...spec, privateFileAccess: ownerOnlyFileAccess }, options);
const startDetachedHostProxyWorker = (
  options: Omit<Parameters<typeof startDetachedHostProxyWorkerWithPrivateFileAccess>[0], "privateFileAccess">,
) =>
  startDetachedHostProxyWorkerWithPrivateFileAccess({
    ...options,
    privateFileAccess: ownerOnlyFileAccess,
  }).pipe(Effect.provide(WorkerConfig.layerWith({ env: {}, sources: { user: false, env: false } })));
const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make("/srv/apps/demo") };
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("demo"),
  name: "demo",
  slug: "demo",
  root: app.root,
  provider: ProviderId.make("lando"),
  services: {},
});

const hasNodeCode = (cause: unknown, code: string): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === code;

const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (cause instanceof Error && hasNodeCode(cause, "ESRCH")) return false;
    throw cause;
  }
};

const makeInputWorker = async (root: string): Promise<string> => {
  const path = join(root, "input-worker.ts");
  await writeFile(
    path,
    `const delayMs = Number(process.argv[2] ?? "0");
if (delayMs > 0) await Bun.sleep(delayMs);
let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
console.log(JSON.stringify({
  _tag: "ready",
  appId: "demo",
  sessionId: "session-input",
  token: String(Buffer.byteLength(input)),
  controlToken: "control-token",
  socketPath: "/tmp/host-proxy.sock",
  shimPath: "/tmp/lando",
}));
`,
  );
  return path;
};

describe("detached host-proxy worker payload delivery", () => {
  test("invalid worker input never reflects secret-bearing snapshot bytes in diagnostics", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-secret-input-"));
    const secret = "snapshot-credential-that-is-not-an-environment-secret";
    const worker = await defaultSpawnWorker({
      argv: hostProxyWorkerArgv({ ...hostProxyWorkerEntry(), appId: "demo" }),
      logsDir: root,
    });
    try {
      await worker.writeStdin(JSON.stringify({ config: { proxy: { credential: secret } }, plan: secret }));
      await expect(worker.readReady()).rejects.toBeInstanceOf(Error);
      expect(await Bun.file(worker.logPath).text()).not.toContain(secret);
    } finally {
      await worker.terminate();
      await rm(root, { recursive: true, force: true });
    }
  });
  test("delivers the complete payload before closing worker stdin", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-input-"));
    const worker = await defaultSpawnWorker({ argv: [process.execPath, await makeInputWorker(root), "0"] });
    try {
      const payload = "complete payload\n";

      await worker.writeStdin(payload);
      const ready = await worker.readReady();

      expect(ready.token).toBe(String(Buffer.byteLength(payload)));
    } finally {
      await worker.terminate();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("waits for a slow worker to drain pipe backpressure", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-input-"));
    const worker = await defaultSpawnWorker({ argv: [process.execPath, await makeInputWorker(root), "250"] });
    try {
      const payload = "x".repeat(2 * MEBIBYTE);
      let delivered = false;

      const delivery = worker.writeStdin(payload).then(() => {
        delivered = true;
      });
      await Bun.sleep(50);

      expect(delivered).toBe(false);
      await delivery;
      const ready = await worker.readReady();
      expect(ready.token).toBe(String(Buffer.byteLength(payload)));
    } finally {
      await worker.terminate();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a payload larger than the bounded startup frame", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-input-"));
    const worker = await defaultSpawnWorker({
      argv: [process.execPath, await makeInputWorker(root), "5000"],
    });
    try {
      const oversized = "x".repeat(16 * MEBIBYTE + 1);
      let failure: Error | undefined;

      try {
        await worker.writeStdin(oversized);
      } catch (cause) {
        if (cause instanceof Error) failure = cause;
        else throw cause;
      }

      if (failure === undefined) throw new Error("Expected oversized worker payload to fail.");
      expect(failure.message).toContain("Host-proxy worker startup payload exceeds the 16 MiB limit.");
      expect(failure.message).toContain(worker.logPath);
    } finally {
      await worker.terminate();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("maps oversized startup to a remediated tagged error and terminates the worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-input-"));
    const scriptPath = await makeInputWorker(root);
    let spawnedPid: number | undefined;
    const exit = await Effect.runPromiseExit(
      startDetachedHostProxyWorker({
        app,
        plan: { ...plan, name: "x".repeat(16 * MEBIBYTE + 1) },
        paths: { userDataRoot: root },
        shimArtifactPath: join(root, "lando"),
        spawnWorker: async () => {
          const worker = await defaultSpawnWorker({
            argv: [process.execPath, scriptPath, "500"],
            logsDir: root,
          });
          spawnedPid = worker.pid;
          return worker;
        },
      }),
    );
    try {
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Success") throw new Error("Expected oversized startup to fail.");
      const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(failure).toMatchObject({
        _tag: "HostProxyTransportUnavailableError",
        message: expect.stringContaining("Host-proxy worker startup payload exceeds the 16 MiB limit."),
        remediation: expect.stringContaining(root),
      });
      expect(await Bun.file(workerStatePath(app, { userDataRoot: root })).exists()).toBe(false);
      expect(spawnedPid).toBeNumber();
      if (spawnedPid !== undefined) expect(pidIsAlive(spawnedPid)).toBe(false);
    } finally {
      if (exit._tag === "Success") await exit.value.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("maps a payload delivery deadline to a remediated tagged error and terminates the worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-input-"));
    const scriptPath = await makeInputWorker(root);
    let spawnedPid: number | undefined;
    const exit = await Effect.runPromiseExit(
      startDetachedHostProxyWorker({
        app,
        plan: { ...plan, name: "x".repeat(2 * MEBIBYTE) },
        paths: { userDataRoot: root },
        shimArtifactPath: join(root, "lando"),
        spawnWorker: async () => {
          const worker = await defaultSpawnWorker(
            { argv: [process.execPath, scriptPath, "300"], logsDir: root },
            { payloadTimeoutMs: 25 },
          );
          spawnedPid = worker.pid;
          return worker;
        },
      }),
    );
    try {
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Success") throw new Error("Expected payload delivery deadline to fail.");
      const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(failure).toMatchObject({
        _tag: "HostProxyTransportUnavailableError",
        message: expect.stringContaining("Unable to deliver detached worker startup payload."),
        remediation: expect.stringContaining(root),
      });
      expect(await Bun.file(workerStatePath(app, { userDataRoot: root })).exists()).toBe(false);
      expect(spawnedPid).toBeNumber();
      if (spawnedPid !== undefined) expect(pidIsAlive(spawnedPid)).toBe(false);
    } finally {
      if (exit._tag === "Success") await exit.value.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("detached host-proxy worker readiness diagnostics", () => {
  test("maps a worker crash before reading stdin onto a tagged error that names the log file", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-host-proxy-crash-map-"));
    const logsDir = join(root, "logs");
    const exit = await Effect.runPromiseExit(
      startDetachedHostProxyWorker({
        app,
        plan: { ...plan, name: "x".repeat(2 * MEBIBYTE) },
        paths: { userCacheRoot: root, userDataRoot: root },
        shimArtifactPath: join(root, "lando"),
        spawnWorker: (spec) => closedInputWorker(logsDir, true, spec),
      }),
    );
    try {
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Success") throw new Error("Expected crashed worker to fail.");
      const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(failure).toMatchObject({
        _tag: "HostProxyTransportUnavailableError",
        remediation: `Inspect ${join(logsDir, `host-proxy-worker-demo-${appRootFingerprint(app.root)}.log`)} for the worker crash.`,
      });
      expect(String(failure.message)).toContain("exitCode=7");
      expect(String(failure.message)).toContain("controlled worker crash");
    } finally {
      if (exit._tag === "Success") await exit.value.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
