import { type Server, type Socket, createServer } from "node:net";
import { Schema } from "effect";
import type { PrivateFileAccessProcess, PrivateFileAccessSpawn } from "../src/private-file-worker.ts";

const WorkerRequest = Schema.Struct({
  id: Schema.String,
  operation: Schema.Literals(["enforce", "verify"]),
  path: Schema.String,
});
const WorkerFrame = Schema.Struct({
  token: Schema.String,
  id: Schema.String,
  operation: Schema.Literals(["enforce", "verify"]),
  pathBase64: Schema.String,
});

export type WorkerRequest = typeof WorkerRequest.Type;
export type WorkerOutcome =
  | { readonly kind: "response"; readonly line?: string; readonly ok?: boolean; readonly error?: string }
  | { readonly kind: "exit"; readonly code: number };

export interface RecordingWorkerSpawn {
  readonly spawn: PrivateFileAccessSpawn;
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  readonly requests: ReadonlyArray<WorkerRequest>;
  readonly frames: ReadonlyArray<Uint8Array>;
  readonly tokens: ReadonlyArray<string>;
  readonly connectionCount: () => number;
  readonly firstRequest: Promise<void>;
  readonly spawnCount: () => number;
  readonly killCount: () => number;
}

/**
 * Emulates the PowerShell worker's loopback protocol for real: listen on
 * 127.0.0.1 port 0, announce the port as the first stdout line, then accept
 * one connection per operation whose single JSON line presents the
 * environment token alongside the request, answer it, and close that
 * connection while the listener stays up. A wrong token closes only that
 * connection, like the script.
 */
export const makeRecordingWorkerSpawn = (
  respond: (request: WorkerRequest) => WorkerOutcome | Promise<WorkerOutcome> = () => ({
    kind: "response",
    ok: true,
  }),
): RecordingWorkerSpawn => {
  const requests: WorkerRequest[] = [];
  const frames: Uint8Array[] = [];
  const tokens: string[] = [];
  const commands: Array<ReadonlyArray<string>> = [];
  let spawns = 0;
  let kills = 0;
  let connections = 0;
  let resolveFirstRequest: () => void = () => undefined;
  const firstRequest = new Promise<void>((resolve) => {
    resolveFirstRequest = resolve;
  });
  const spawn: PrivateFileAccessSpawn = (command, options) => {
    spawns += 1;
    commands.push(command);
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
    let server: Server | undefined;
    const sockets = new Set<Socket>();
    const finish = (code: number): void => {
      if (exitCode !== null) return;
      exitCode = code;
      for (const socket of sockets) socket.destroy();
      server?.close();
      stdoutController?.close();
      resolveExit(code);
    };
    server = createServer((accepted) => {
      connections += 1;
      sockets.add(accepted);
      accepted.setNoDelay(true);
      accepted.on("error", () => undefined);
      accepted.on("close", () => sockets.delete(accepted));
      let buffer = "";
      let answered = false;
      accepted.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0 && !answered) {
          const line = buffer.slice(0, newline).replace(/\r$/u, "");
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          answered = true;
          frames.push(new TextEncoder().encode(`${line}\n`));
          const frame = Schema.decodeUnknownSync(WorkerFrame, { onExcessProperty: "error" })(
            JSON.parse(line),
          );
          tokens.push(frame.token);
          if (frame.token !== options.env.LANDO_PRIVATE_FILE_WORKER_TOKEN) {
            accepted.destroy();
            return;
          }
          const request = {
            id: frame.id,
            operation: frame.operation,
            path: Buffer.from(frame.pathBase64, "base64").toString("utf16le"),
          };
          requests.push(request);
          resolveFirstRequest();
          Promise.resolve(respond(request)).then(
            (outcome) => {
              if (exitCode !== null) return;
              if (outcome.kind === "exit") {
                finish(outcome.code);
                return;
              }
              const response =
                outcome.line ??
                JSON.stringify({
                  id: request.id,
                  ok: outcome.ok ?? true,
                  ...(outcome.error === undefined ? {} : { error: outcome.error }),
                });
              accepted.end(`${response}\n`);
            },
            () => {
              if (exitCode === null) accepted.destroy();
            },
          );
        }
      });
    });
    server.on("error", () => finish(1));
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      if (exitCode !== null || address === null || typeof address === "string") return;
      stdoutController?.enqueue(new TextEncoder().encode(`${address.port}\n`));
    });
    const processHandle: PrivateFileAccessProcess = {
      stdout,
      stderr,
      exited,
      get exitCode() {
        return exitCode;
      },
      kill: () => {
        kills += 1;
        finish(0);
      },
    };
    return processHandle;
  };
  return {
    spawn,
    commands,
    requests,
    frames,
    tokens,
    firstRequest,
    spawnCount: () => spawns,
    killCount: () => kills,
    connectionCount: () => connections,
  };
};
