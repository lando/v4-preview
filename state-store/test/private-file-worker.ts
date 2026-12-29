import { Schema } from "effect";
import type { PrivateFileAccessProcess, PrivateFileAccessSpawn } from "../src/private-file-worker.ts";

const WorkerRequest = Schema.Struct({
  id: Schema.String,
  operation: Schema.Literals(["enforce", "verify", "enforce-directory", "verify-directory"]),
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
  readonly firstRequest: Promise<void>;
  readonly spawnCount: () => number;
  readonly killCount: () => number;
}

/**
 * Emulates the one-shot PowerShell worker: each spawn carries one
 * operation in environment variables, answers with one JSON line on
 * stdout, and exits (0 on success, 1 on refusal). A request whose
 * environment is missing or malformed exits 1 without answering, like
 * the script failing closed.
 */
export const makeRecordingWorkerSpawn = (
  respond: (request: WorkerRequest) => WorkerOutcome | Promise<WorkerOutcome> = () => ({
    kind: "response",
    ok: true,
  }),
): RecordingWorkerSpawn => {
  const requests: WorkerRequest[] = [];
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
    const id = options.env.LANDO_PRIVATE_FILE_WORKER_ID;
    const operation = options.env.LANDO_PRIVATE_FILE_WORKER_OPERATION;
    const pathBase64 = options.env.LANDO_PRIVATE_FILE_WORKER_PATH_BASE64;
    if (id === undefined || operation === undefined || pathBase64 === undefined) {
      queueMicrotask(() => finish(1));
    } else {
      const request = Schema.decodeUnknownSync(WorkerRequest, { onExcessProperty: "error" })({
        id,
        operation,
        path: Buffer.from(pathBase64, "base64").toString("utf16le"),
      });
      requests.push(request);
      resolveFirstRequest();
      Promise.resolve(respond(request)).then(
        (outcome) => {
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
          finish(ok ? 0 : 1);
        },
        () => finish(1),
      );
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
    firstRequest,
    spawnCount: () => spawns,
    killCount: () => kills,
  };
};
