import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import type { PrivateFileAccessProcess, PrivateFileAccessSpawn } from "../src/private-file-worker.ts";

const operation = Schema.Literals(["enforce", "verify", "enforce-directory", "verify-directory"]);
const WorkerRequest = Schema.Struct({
  id: Schema.String,
  operation,
  path: Schema.String,
});

export type WorkerRequest = typeof WorkerRequest.Type;
export type WorkerOutcome =
  | { readonly kind: "response"; readonly line?: string; readonly ok?: boolean; readonly error?: string }
  | { readonly kind: "exit"; readonly code: number };

export interface RecordingWorkerSpawn {
  readonly spawn: PrivateFileAccessSpawn;
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  readonly envs: ReadonlyArray<Readonly<Record<string, string | undefined>>>;
  readonly requests: ReadonlyArray<WorkerRequest>;
  readonly rawRequests: ReadonlyArray<string>;
  readonly firstRequest: Promise<void>;
  readonly spawnCount: () => number;
  readonly killCount: () => number;
}

/**
 * Emulates the persistent PowerShell worker: one spawn announces
 * readiness on stdout, then polls its request directory for
 * request-<seq>.json files, validates the per-worker token (mismatches
 * are deleted unanswered, like the script), answers each request with
 * one JSON line on stdout, and stays alive across refusals. A spawn
 * whose environment is missing the token, request directory, or parent
 * pid exits 1 without answering, like the script failing closed.
 */
export const makeRecordingWorkerSpawn = (
  respond: (request: WorkerRequest) => WorkerOutcome | Promise<WorkerOutcome> = () => ({
    kind: "response",
    ok: true,
  }),
): RecordingWorkerSpawn => {
  const requests: WorkerRequest[] = [];
  const rawRequests: string[] = [];
  const commands: Array<ReadonlyArray<string>> = [];
  const envs: Array<Readonly<Record<string, string | undefined>>> = [];
  let spawns = 0;
  let kills = 0;
  let resolveFirstRequest: () => void = () => undefined;
  const firstRequest = new Promise<void>((resolve) => {
    resolveFirstRequest = resolve;
  });
  const spawn: PrivateFileAccessSpawn = (command, options) => {
    spawns += 1;
    commands.push(command);
    envs.push(options.env);
    let exitCode: number | null = null;
    let resolveExit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stdoutController = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start: (controller) => controller.close(),
    });
    const finish = (code: number): void => {
      if (exitCode !== null) return;
      exitCode = code;
      try {
        stdoutController?.close();
      } catch {
        // Already closed by an earlier finish.
      }
      resolveExit(code);
    };
    const token = options.env.LANDO_PRIVATE_FILE_WORKER_TOKEN;
    const requestDir = options.env.LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR;
    const parentPid = options.env.LANDO_PRIVATE_FILE_WORKER_PARENT_PID;
    if (token === undefined || requestDir === undefined || parentPid === undefined) {
      queueMicrotask(() => finish(1));
    } else {
      stdoutController?.enqueue(new TextEncoder().encode('{"ready":true}\n'));
      void (async () => {
        while (exitCode === null) {
          let names: string[];
          try {
            names = (await readdir(requestDir)).filter((name) => /^request-.*\.json$/u.test(name)).sort();
          } catch {
            return;
          }
          if (names.length === 0) {
            await Bun.sleep(2);
            continue;
          }
          for (const name of names) {
            if (exitCode !== null) return;
            const file = join(requestDir, name);
            let raw: string;
            try {
              raw = await readFile(file, "utf8");
            } catch {
              continue;
            }
            await rm(file, { force: true }).catch(() => undefined);
            let parsed: { token?: unknown; id?: unknown; operation?: unknown; pathBase64?: unknown };
            try {
              parsed = JSON.parse(raw) as typeof parsed;
            } catch {
              continue;
            }
            if (parsed.token !== token) continue;
            const request = Schema.decodeUnknownSync(WorkerRequest, { onExcessProperty: "error" })({
              id: parsed.id,
              operation: parsed.operation,
              path: Buffer.from(String(parsed.pathBase64), "base64").toString("utf16le"),
            });
            rawRequests.push(raw);
            requests.push(request);
            resolveFirstRequest();
            let outcome: WorkerOutcome;
            try {
              outcome = await respond(request);
            } catch {
              finish(1);
              return;
            }
            if (exitCode !== null) return;
            if (outcome.kind === "exit") {
              finish(outcome.code);
              return;
            }
            const ok = outcome.ok ?? true;
            const response =
              outcome.line ??
              JSON.stringify({
                id: request.id,
                ok,
                ...(outcome.error === undefined ? {} : { error: outcome.error }),
              });
            stdoutController?.enqueue(new TextEncoder().encode(`${response}\n`));
          }
        }
      })();
    }
    const processHandle: PrivateFileAccessProcess = {
      stdout,
      stderr,
      exited,
      get exitCode() {
        return exitCode;
      },
      kill: () => {
        if (exitCode === null) kills += 1;
        finish(1);
      },
    };
    return processHandle;
  };
  return {
    spawn,
    commands,
    envs,
    requests,
    rawRequests,
    firstRequest,
    spawnCount: () => spawns,
    killCount: () => kills,
  };
};
