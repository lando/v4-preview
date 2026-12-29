import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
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
      privateFileAclExecutable(
        {
          systemRoot: "D:\\Windows",
          env: { ProgramFiles: "D:\\Program Files" },
          arch: "arm64",
          platform: "win32",
        },
        () => true,
      ),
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

  test("selects Windows PowerShell when native pwsh is absent on Windows ARM", () => {
    expect(
      privateFileAclExecutable(
        {
          systemRoot: "D:\\Windows",
          env: { ProgramFiles: "D:\\Program Files" },
          arch: "arm64",
          platform: "win32",
        },
        () => false,
      ),
    ).toBe(win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  });

  test("bounds a worker that never responds", async () => {
    const spawn = makeRecordingWorkerSpawn(() => new Promise(() => undefined));
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      timeoutMs: 25,
      spawn: spawn.spawn,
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

  test("carries requests as files in the request directory, never argv or a stream", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    try {
      await worker.enforce("D:\\tmp\\env.json");
      // The spawn environment carries only the worker wiring: a random
      // token, the request directory, and the parent pid. The operation
      // and path ride in the dropped request file, path base64-encoded,
      // and never reach argv.
      const env = spawn.envs[0] ?? {};
      expect(env.LANDO_PRIVATE_FILE_WORKER_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
      expect(env.LANDO_PRIVATE_FILE_WORKER_PARENT_PID).toBe(String(process.pid));
      const requestDir = env.LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR ?? "";
      expect(requestDir).not.toBe("");
      expect(existsSync(requestDir)).toBe(true);
      expect(env.LANDO_PRIVATE_FILE_WORKER_OPERATION).toBeUndefined();
      expect(env.LANDO_PRIVATE_FILE_WORKER_PATH_BASE64).toBeUndefined();
      expect(spawn.commands[0]?.join(" ")).not.toContain("env.json");
      const raw = JSON.parse(spawn.rawRequests[0] ?? "{}") as Record<string, string>;
      expect(raw.token).toBe(env.LANDO_PRIVATE_FILE_WORKER_TOKEN);
      expect(raw.id).toBe("1");
      expect(raw.operation).toBe("enforce");
      expect(Buffer.from(raw.pathBase64 ?? "", "base64").toString("utf16le")).toBe("D:\\tmp\\env.json");
      expect(spawn.rawRequests[0]).not.toContain("env.json");
    } finally {
      await worker.close();
    }
  });

  test("close removes the request directory", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    await worker.enforce("D:\\tmp\\cleanup.json");
    const requestDir = spawn.envs[0]?.LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR ?? "";
    expect(existsSync(requestDir)).toBe(true);
    await worker.close();
    expect(existsSync(requestDir)).toBe(false);
    expect(spawn.killCount()).toBe(1);
  });

  test("deletes request files without the worker token, unanswered", async () => {
    // Given a worker (the recording fake mirrors the script) with a
    // known token and request directory
    const requestDir = await mkdtemp(join(tmpdir(), "lando-acl-token-"));
    const spawn = makeRecordingWorkerSpawn();
    const child = spawn.spawn(["powershell.exe"], {
      env: {
        LANDO_PRIVATE_FILE_WORKER_TOKEN: "expected-token",
        LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR: requestDir,
        LANDO_PRIVATE_FILE_WORKER_PARENT_PID: String(process.pid),
      },
    });
    try {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      const readLine = async (): Promise<string> => {
        let text = "";
        while (!text.includes("\n")) {
          const next = await reader.read();
          if (next.done || next.value === undefined) break;
          text += decoder.decode(next.value, { stream: true });
        }
        return text;
      };
      expect(await readLine()).toContain('"ready":true');
      const request = (token: string) =>
        JSON.stringify({
          token,
          id: "1",
          operation: "enforce",
          pathBase64: Buffer.from("D:\\tmp\\token.json", "utf16le").toString("base64"),
        });
      // When a request file carries the wrong token, then it is deleted
      // and no response line follows
      await writeFile(join(requestDir, "request-00000001.json"), request("wrong-token"));
      await Bun.sleep(75);
      expect(existsSync(join(requestDir, "request-00000001.json"))).toBe(false);
      expect(spawn.requests).toEqual([]);
      // And a correctly tokened request is answered
      await writeFile(join(requestDir, "request-00000002.json"), request("expected-token"));
      expect(await readLine()).toContain('"ok":true');
      expect(spawn.requests).toEqual([{ id: "1", operation: "enforce", path: "D:\\tmp\\token.json" }]);
    } finally {
      child.kill();
      await rm(requestDir, { recursive: true, force: true });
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

  test("reuses one persistent process for sequential operations", async () => {
    const spawn = makeRecordingWorkerSpawn();
    const worker = makeWorker(spawn);
    try {
      await worker.enforce("D:\\tmp\\first.json");
      await worker.verify("D:\\tmp\\second.json");
      // Persistent: one PowerShell process serves both operations via
      // request files; no per-operation cold start.
      expect(spawn.spawnCount()).toBe(1);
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

  test("allows a slow cold start, then bounds warm operations", async () => {
    // The first operation pays the cold start and gets the cold-start
    // deadline; later operations reuse the worker under the warm one.
    let calls = 0;
    const slow = makeRecordingWorkerSpawn(() => {
      calls += 1;
      return calls === 1
        ? new Promise<WorkerOutcome>((resolve) => {
            setTimeout(() => resolve({ kind: "response" }), 60);
          })
        : { kind: "response", ok: true };
    });
    const worker = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      spawn: slow.spawn,
      timeoutMs: 15,
      coldStartTimeoutMs: 1_000,
    });
    try {
      await worker.enforce("D:\\tmp\\first.json");
      await worker.verify("D:\\tmp\\second.json");
      expect(slow.spawnCount()).toBe(1);
    } finally {
      await worker.close();
    }
    const stalled = makeRecordingWorkerSpawn(
      () =>
        new Promise<WorkerOutcome>((resolve) => {
          setTimeout(() => resolve({ kind: "response" }), 60);
        }),
    );
    const bounded = makePrivateFileAccessWorker({
      systemRoot: "D:\\Windows",
      env: {},
      spawn: stalled.spawn,
      coldStartTimeoutMs: 15,
    });
    try {
      await expect(bounded.enforce("D:\\tmp\\stalled.json")).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(stalled.killCount()).toBe(1);
    } finally {
      await bounded.close();
    }
  });

  test.each(["enforce", "verify"] as const)(
    "sends ASCII-only %s request files for Unicode paths",
    async (operation) => {
      // Given non-ASCII names, a surrogate pair, and isolated UTF-16 surrogate code units
      const path = "D:\\café-資料-😀\\秘密-\ud800-\udfff.json";
      const spawn = makeRecordingWorkerSpawn();
      const worker = makeWorker(spawn);
      try {
        // When the path crosses the subprocess boundary
        await worker[operation](path);
        // Then the request file content and the token/pid wiring are
        // ASCII and the semantic path is preserved exactly
        const env = spawn.envs[0] ?? {};
        const ascii = [
          spawn.rawRequests[0] ?? "",
          env.LANDO_PRIVATE_FILE_WORKER_TOKEN ?? "",
          env.LANDO_PRIVATE_FILE_WORKER_PARENT_PID ?? "",
        ];
        expect(ascii.every((value) => [...value].every((char) => char.charCodeAt(0) < 128))).toBe(true);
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
                  "worker-script-script-start\r\nnoise D:\\secret\\path\r\nworker-script-request operation=enforce id=1\r\nworker-script-response-written id=1 ok=true\r\n",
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
  test("answers on stdout with stdin ignored and settles exit", async () => {
    // Given a child that answers on stdout and reports stdin EOF,
    // like the persistent PowerShell worker answering an operation
    const script =
      'process.stdout.write(JSON.stringify({ id: "1", ok: true }) + "\\n");process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("stdin-eof\\n"));';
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
      expect(received).toBe('{"id":"1","ok":true}\nstdin-eof\n');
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
