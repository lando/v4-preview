import { describe, expect, jest, test } from "bun:test";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { gunzipSync } from "node:zlib";
import { Effect, Result } from "effect";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "../../src/lock.ts";
import {
  OWNER_ONLY_FILE_ACL_WORKER_SCRIPT,
  childProcessPrivateFileAccessSpawn,
  makePrivateFileAccessWorker,
  privateFileAclExecutable,
} from "../../src/private-file-worker.ts";
import { type WorkerOutcome, makeRecordingWorkerSpawn } from "../private-file-worker.ts";

const makeWorker = (spawn: ReturnType<typeof makeRecordingWorkerSpawn>) =>
  makePrivateFileAccessWorker({
    systemRoot: "D:\\Windows",
    env: {},
    spawn: spawn.spawn,
  });

const closesPromptly = async (close: Promise<void>): Promise<boolean> =>
  Promise.race([close.then(() => true), Bun.sleep(100).then(() => false)]);

const settlesAsRejected = async (operation: Promise<void>): Promise<boolean> =>
  operation.then(
    () => false,
    () => true,
  );

describe("private-file ACL worker lifecycle", () => {
  test("selects native pwsh on Windows ARM", () => {
    expect(
      privateFileAclExecutable({
        systemRoot: "D:\\Windows",
        env: { ProgramFiles: "D:\\Program Files" },
        arch: "arm64",
        platform: "win32",
      }),
    ).toBe(win32.join("D:\\Program Files", "PowerShell", "7", "pwsh.exe"));
  });

  test("selects Windows PowerShell on Windows x64", () => {
    expect(
      privateFileAclExecutable({
        systemRoot: "D:\\Windows",
        env: {},
        arch: "x64",
        platform: "win32",
      }),
    ).toBe(win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  });

  test("refuses Windows ARM when Program Files is missing", () => {
    expect(
      privateFileAclExecutable({
        systemRoot: "D:\\Windows",
        env: { SystemRoot: "D:\\Windows" },
        arch: "arm64",
        platform: "win32",
      }),
    ).toBeUndefined();
  });

  test("bounds a worker that never announces its port", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      timeoutMs: 25,
      spawn: (command, options) => {
        const child = spawn.spawn(command, options);
        return { ...child, stdout: new ReadableStream<Uint8Array>({ start: () => undefined }) };
      },
    });
    try {
      const outcome = await Promise.race([
        worker.enforce("D:\\tmp\\lock").then(
          () => "accepted",
          () => "rejected",
        ),
        Bun.sleep(1000).then(() => "stalled"),
      ]);
      expect(outcome).toBe("rejected");
      expect(spawn.killCount()).toBe(1);
    } finally {
      await worker.close();
    }
  });

  test("bounds a stalled loopback connect", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      timeoutMs: 25,
      spawn: spawn.spawn,
      connect: () => new Promise(() => undefined),
    });
    try {
      const outcome = await Promise.race([
        worker.enforce("D:\\tmp\\lock").then(
          () => "accepted",
          () => "rejected",
        ),
        Bun.sleep(1000).then(() => "stalled"),
      ]);
      expect(outcome).toBe("rejected");
      expect(spawn.killCount()).toBe(1);
    } finally {
      await worker.close();
    }
  });

  test("presents the environment token inside the single request line", async () => {
    const spawn = makeRecordingWorkerSpawn();
    let childEnv: Readonly<Record<string, string | undefined>> | undefined;
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      spawn: (command, options) => {
        childEnv = options.env;
        return spawn.spawn(command, options);
      },
    });
    try {
      await worker.enforce("D:\\tmp\\token.json");
      const token = childEnv?.LANDO_PRIVATE_FILE_WORKER_TOKEN;
      expect(token).toBeDefined();
      expect(token ?? "").toMatch(/^[0-9a-f]{64}$/u);
      expect(spawn.tokens).toEqual([token ?? ""]);
    } finally {
      await worker.close();
    }
  });
  test("delivers the worker script compressed, well under the Windows command-line limit", async () => {
    // Given a spawned worker
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    try {
      await worker.enforce("D:\\tmp\\bootstrap.json");
      // Then the whole argv stays under half the 32,767-character Windows
      // command-line limit: the uncompressed script as -EncodedCommand
      // reached 40,824 characters and uv_spawn failed with ENAMETOOLONG
      // before PowerShell ever started (PR #4403 native CI).
      const command = spawn.commands[0] ?? [];
      expect(command.join(" ").length).toBeLessThan(16_384);
      // And the encoded bootstrap carries a gzip payload that round-trips
      // to exactly the worker script, so compression cannot corrupt it.
      const encoded = command[command.indexOf("-EncodedCommand") + 1] ?? "";
      const bootstrap = Buffer.from(encoded, "base64").toString("utf16le");
      expect(bootstrap).toContain("[IO.Compression.GZipStream]");
      expect(bootstrap).toContain("ScriptBlock]::Create");
      const payload = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/u.exec(bootstrap)?.[1] ?? "";
      expect(gunzipSync(Buffer.from(payload, "base64")).toString("utf8")).toBe(
        OWNER_ONLY_FILE_ACL_WORKER_SCRIPT,
      );
    } finally {
      await worker.close();
    }
  });

  test("delivers sequential requests over one connection each", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    try {
      await worker.enforce("D:\\tmp\\first.json");
      await worker.verify("D:\\tmp\\second.json");
      // One worker process and listener, but a fresh connection per
      // operation, each presenting the same per-worker token in its
      // single request line: no connection ever carries a second line.
      expect(spawn.spawnCount()).toBe(1);
      expect(spawn.connectionCount()).toBe(2);
      expect(spawn.tokens).toHaveLength(2);
      expect(spawn.tokens[0]).toBe(spawn.tokens[1]);
      expect(spawn.requests).toEqual([
        { id: "1", operation: "enforce", path: "D:\\tmp\\first.json" },
        { id: "2", operation: "verify", path: "D:\\tmp\\second.json" },
      ]);
    } finally {
      await worker.close();
    }
  });

  test.each(["enforce", "verify"] as const)(
    "bounds a stalled %s during lock acquisition",
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), "lando-stalled-acl-"));
      const lockPath = join(root, `mutation${ADVISORY_LOCK_SUFFIX}`);
      const binary = join(root, "lando");
      const candidate = join(root, "candidate");
      await writeFile(binary, "old");
      await writeFile(candidate, "new");
      if (operation === "verify")
        await writeFile(
          lockPath,
          JSON.stringify({ pid: process.pid, token: "other", createdAt: Date.now() }),
          { mode: 0o600 },
        );
      const spawn = makeRecordingWorkerSpawn(() => new Promise(() => undefined));
      const worker = makePrivateFileAccessWorker({
        systemRoot: "D:\\Windows",
        env: {},
        spawn: spawn.spawn,
        timeoutMs: 25,
      });
      try {
        const acquisition = Effect.runPromise(
          Effect.result(
            Effect.scoped(
              acquireAdvisoryLockAt(lockPath, "replacement", {
                privateFileAccess: worker,
              }).pipe(Effect.andThen(Effect.tryPromise(() => rename(candidate, binary)))),
            ),
          ),
        );
        const outcome = await Promise.race([acquisition, Bun.sleep(1000).then(() => "stalled" as const)]);
        expect(outcome).not.toBe("stalled");
        if (outcome === "stalled") return;
        expect(Result.isFailure(outcome) && outcome.failure).toMatchObject({
          _tag: "StateStoreError",
          cause: expect.objectContaining({ name: "TimeoutError" }),
        });
        expect(spawn.requests[0]?.operation).toBe(operation);
        expect(spawn.killCount()).toBe(1);
        expect(await Bun.file(binary).text()).toBe("old");
        expect(await Bun.file(candidate).text()).toBe("new");
        expect(await Bun.file(lockPath).exists()).toBe(process.platform === "win32");
      } finally {
        await worker.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("allows slow first responses after spawn and restart, but times out a slow warm request", async () => {
    const responseDelayMs = 60;
    let requestStarted = Promise.withResolvers<void>();
    const spawn = makeRecordingWorkerSpawn(() => {
      const response = new Promise<WorkerOutcome>((resolve) => {
        setTimeout(() => resolve({ kind: "response" }), responseDelayMs);
      });
      requestStarted.resolve();
      return response;
    });
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      spawn: spawn.spawn,
      timeoutMs: 15,
      coldStartTimeoutMs: 1_000,
    });
    const advanceToResponse = async (operation: Promise<void>): Promise<void> => {
      await requestStarted.promise;
      requestStarted = Promise.withResolvers<void>();
      jest.advanceTimersByTime(responseDelayMs);
      return operation;
    };
    jest.useFakeTimers();
    try {
      const first = "D:\\tmp\\first.json";
      const warm = "D:\\tmp\\warm.json";
      const restarted = "D:\\tmp\\restart.json";
      await advanceToResponse(worker.enforce(first));
      await expect(advanceToResponse(worker.verify(warm))).rejects.toMatchObject({ name: "TimeoutError" });
      expect(spawn.killCount()).toBe(1);
      await advanceToResponse(worker.verify(restarted));
      expect(spawn.spawnCount()).toBe(2);
      expect(spawn.requests.map(({ path }) => path)).toEqual([first, warm, restarted]);
    } finally {
      jest.useRealTimers();
      await worker.close();
    }
  });

  test.each(["enforce", "verify"] as const)(
    "sends ASCII-only %s frames for Unicode paths",
    async (operation) => {
      // Given non-ASCII names, a surrogate pair, and isolated UTF-16 surrogate code units
      const path = "D:\\café-資料-😀\\秘密-\ud800-\udfff.json";
      const spawn = makeRecordingWorkerSpawn();
      const worker = makeWorker(spawn);
      try {
        // When the path crosses the subprocess boundary
        await worker[operation](path);
        // Then every wire byte is ASCII and the semantic path is preserved exactly
        expect(spawn.frames).toHaveLength(1);
        expect(spawn.frames.every((frame) => frame.every((byte) => byte < 128))).toBe(true);
        expect(spawn.requests).toEqual([{ id: "1", operation, path }]);
      } finally {
        await worker.close();
      }
    },
  );

  test("closes promptly while an active request never responds", async () => {
    // Given an active request whose worker never writes a response
    const spawn = makeRecordingWorkerSpawn(() => new Promise(() => undefined));
    const worker = makeWorker(spawn);
    const active = worker.enforce("D:\\tmp\\active.json");
    void active.catch(() => undefined);
    await spawn.firstRequest;

    // When the worker is closed
    const close = worker.close();

    // Then close resolves promptly, kills the child, and rejects the active request
    expect(await closesPromptly(close)).toBe(true);
    expect(spawn.killCount()).toBe(1);
    expect(await settlesAsRejected(active)).toBe(true);
  });

  test("rejects queued requests without executing them when closed", async () => {
    // Given one active request and one queued request
    const spawn = makeRecordingWorkerSpawn(() => new Promise(() => undefined));
    const worker = makeWorker(spawn);
    const active = worker.enforce("D:\\tmp\\active.json");
    const queued = worker.verify("D:\\tmp\\queued.json");
    void active.catch(() => undefined);
    void queued.catch(() => undefined);
    await spawn.firstRequest;

    // When the worker is closed
    const close = worker.close();

    // Then both requests reject and the queued request never reaches PowerShell
    expect(await closesPromptly(close)).toBe(true);
    expect(await settlesAsRejected(active)).toBe(true);
    expect(await settlesAsRejected(queued)).toBe(true);
    expect(spawn.requests.map(({ path }) => path)).toEqual(["D:\\tmp\\active.json"]);
  });

  test("drains worker stderr stage lines and noise without breaking requests", async () => {
    // Given a worker whose stderr carries TEMPORARY debug stage lines plus
    // arbitrary noise, with forwarding enabled through the worker env
    const spawn = makeRecordingWorkerSpawn();
    const encoder = new TextEncoder();
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: { LANDO_VALUE_FILE_DEBUG: "1" },
      spawn: (command, options) => {
        const child = spawn.spawn(command, options);
        return {
          ...child,
          stderr: new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(
                encoder.encode(
                  "worker-script-script-start\r\nnoise D:\\secret\\path\r\nworker-script-chunk-received bytes=638 total=638\r\nworker-script-line-received id=1\r\nworker-script-response-written id=1 ok=true\r\n",
                ),
              );
              controller.close();
            },
          }),
        };
      },
    });
    try {
      // When a request runs, then it still answers and close still settles
      await worker.enforce("D:\\tmp\\noisy.json");
      expect(spawn.requests).toEqual([{ id: "1", operation: "enforce", path: "D:\\tmp\\noisy.json" }]);
    } finally {
      await worker.close();
    }
  });

  test("rejects use after close without spawning a process", async () => {
    // Given a worker whose scope has closed before first use
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    await worker.close();

    // When an operation starts after close, then it fails without spawning PowerShell
    expect(await settlesAsRejected(worker.enforce("D:\\tmp\\late.json"))).toBe(true);
    expect(spawn.spawnCount()).toBe(0);
    await worker.close();
  });

  test("does not emit unhandled rejections while closing active and queued requests", async () => {
    // Given handled active and queued requests plus an unhandled-rejection observer
    const unhandled: unknown[] = [];
    const onUnhandled = (event: Event): void => {
      if ("reason" in event) unhandled.push(event.reason);
    };
    globalThis.addEventListener("unhandledrejection", onUnhandled);
    try {
      const spawn = makeRecordingWorkerSpawn(() => new Promise(() => undefined));
      const worker = makeWorker(spawn);
      const active = worker.enforce("D:\\tmp\\active.json");
      const queued = worker.verify("D:\\tmp\\queued.json");
      await spawn.firstRequest;

      // When close interrupts both requests
      const close = worker.close();

      // Then every promise settles through its caller without an unhandled rejection
      expect(await closesPromptly(close)).toBe(true);
      const results = await Promise.allSettled([active, queued]);
      expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      globalThis.removeEventListener("unhandledrejection", onUnhandled);
    }
  });
});

describe("child-process ACL worker spawn", () => {
  test("announces on stdout with stdin ignored and settles exit", async () => {
    // Given a child that announces a port on stdout and reports stdin EOF,
    // like the PowerShell worker announcing its loopback listener
    const script =
      "process.stdout.write('49152\\n');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('stdin-eof\\n'));";
    const child = childProcessPrivateFileAccessSpawn([process.execPath, "-e", script], { env: process.env });
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while (!received.includes("stdin-eof")) {
        const next = await reader.read();
        if (next.done || next.value === undefined) break;
        received += decoder.decode(next.value, { stream: true });
      }
      expect(received).toBe("49152\nstdin-eof\n");
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
    }
    // And killing settles the exit promise with a recorded exit code
    await child.exited;
    expect(child.exitCode).not.toBeNull();
  });

  test("settles exit when the executable does not exist", async () => {
    const child = childProcessPrivateFileAccessSpawn(["lando-no-such-executable-4295"], { env: process.env });
    await expect(child.exited).resolves.toBe(1);
    expect(child.exitCode).toBe(1);
  });
});
