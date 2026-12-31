import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { Schema } from "effect";
import { withAclDeadline } from "./private-file-worker-deadline.ts";
import { OWNER_ONLY_FILE_ACL_WORKER_SCRIPT } from "./private-file-worker-script.ts";

export {
  OWNER_ONLY_FILE_ACL_BODY,
  OWNER_ONLY_FILE_ACL_WORKER_SCRIPT,
  VERIFY_OWNER_ONLY_FILE_ACL_BODY,
} from "./private-file-worker-script.ts";

const POWERSHELL_RELATIVE_PATH = ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"] as const;
const PWSH_RELATIVE_PATH = ["PowerShell", "7", "pwsh.exe"] as const;
const MAX_RESPONSE_BYTES = 4_096;
// A new PowerShell process may need to load the security module before replying.
const DEFAULT_COLD_START_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

const windowsPowerShellWorkerEnv = (
  env: Readonly<Record<string, string | undefined>>,
  systemRoot: string,
): Readonly<Record<string, string | undefined>> => {
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toLowerCase() !== "psmodulepath"),
  );
  // PowerShell 5.1 must load its own Security module. A parent pwsh session can
  // prepend PowerShell 7 modules, whose TypeData breaks Set-Acl during autoload.
  childEnv.PSModulePath = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  return childEnv;
};

export interface PrivateFileAccessProcess {
  readonly stdin: {
    readonly write: (data: string | Uint8Array) => number | Promise<number>;
    readonly flush: () => number | Promise<number>;
    readonly end: () => number | Promise<number>;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly kill: () => void;
}

export interface PrivateFileAccessSpawnOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type PrivateFileAccessSpawn = (
  command: ReadonlyArray<string>,
  options: PrivateFileAccessSpawnOptions,
) => PrivateFileAccessProcess;

export interface PrivateFileAclExecutableInput {
  readonly systemRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly arch: string;
  readonly platform: NodeJS.Platform;
}

export const privateFileAclExecutable = (
  input: PrivateFileAclExecutableInput,
  executableExists: (path: string) => boolean = existsSync,
): string | undefined => {
  if (input.platform !== "win32") return undefined;
  if (input.arch === "arm64") {
    const programFiles = input.env.ProgramFiles ?? input.env.PROGRAMFILES;
    if (programFiles !== undefined && win32.isAbsolute(programFiles)) {
      const pwsh = win32.join(programFiles, ...PWSH_RELATIVE_PATH);
      if (executableExists(pwsh)) return pwsh;
    }
  }
  return win32.join(input.systemRoot, ...POWERSHELL_RELATIVE_PATH);
};

export interface PrivateFileAccessWorkerOptions {
  readonly systemRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly spawn: PrivateFileAccessSpawn;
  readonly timeoutMs?: number;
  readonly coldStartTimeoutMs?: number;
  readonly powershellPath?: string;
}

type WorkerOperation = "enforce" | "verify" | "enforce-directory" | "verify-directory";
interface ByteReader {
  readonly read: () => Promise<{ readonly done: boolean; readonly value: Uint8Array | undefined }>;
}

export class InheritedDirectoryAclError extends Error {}

const WorkerResponse = Schema.Union([
  Schema.Struct({ id: Schema.String, ok: Schema.Boolean }),
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(false), inherited: Schema.Literal(true) }),
]);
const decodeResponse = Schema.decodeUnknownSync(WorkerResponse, { onExcessProperty: "error" });
const encodedCommand = Buffer.from(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT, "utf16le").toString("base64");

const readLine = async (reader: ByteReader, state: { buffer: string }): Promise<string> => {
  const decoder = new TextDecoder();
  while (true) {
    const newline = state.buffer.indexOf("\n");
    if (newline >= 0) {
      const line = state.buffer.slice(0, newline).replace(/\r$/u, "");
      state.buffer = state.buffer.slice(newline + 1);
      return line;
    }
    const next = await reader.read();
    if (next.done || next.value === undefined) {
      throw new TypeError("Private file ACL worker exited before responding.");
    }
    state.buffer += decoder.decode(next.value, { stream: true });
    if (state.buffer.length > MAX_RESPONSE_BYTES) {
      throw new TypeError("Private file ACL worker response exceeded the protocol limit.");
    }
  }
};

export const makePrivateFileAccessWorker = (options: PrivateFileAccessWorkerOptions) => {
  const operationTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const coldStartTimeoutMs = options.coldStartTimeoutMs ?? options.timeoutMs ?? DEFAULT_COLD_START_TIMEOUT_MS;
  let processHandle: PrivateFileAccessProcess | undefined;
  let reader: ByteReader | undefined;
  let stderrDrained: Promise<void> | undefined;
  const lineState = { buffer: "" };
  let sequence = 0;
  let queue = Promise.resolve();
  let closed = false;

  const closeProcess = async (): Promise<void> => {
    const current = processHandle;
    processHandle = undefined;
    reader = undefined;
    lineState.buffer = "";
    if (current === undefined) return;
    if (current.exitCode === null) current.kill();
    await withAclDeadline(() => Promise.all([current.exited, stderrDrained]), operationTimeoutMs);
    stderrDrained = undefined;
  };

  const start = (): PrivateFileAccessProcess => {
    const executable = options.powershellPath ?? win32.join(options.systemRoot, ...POWERSHELL_RELATIVE_PATH);
    const child = options.spawn(
      [
        executable,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodedCommand,
      ],
      {
        env:
          win32.basename(executable).toLowerCase() === "powershell.exe"
            ? windowsPowerShellWorkerEnv(options.env, options.systemRoot)
            : options.env,
      },
    );
    processHandle = child;
    reader = child.stdout.getReader();
    stderrDrained = (async () => {
      const stderr = child.stderr.getReader();
      while (true) {
        const next = await stderr.read();
        if (next.done) return;
      }
    })().then(
      () => undefined,
      () => undefined,
    );
    return child;
  };

  const execute = async (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) throw new TypeError("Private file ACL worker is closed.");
    const running = processHandle?.exitCode === null ? processHandle : undefined;
    sequence += 1;
    const id = String(sequence);
    let response: typeof WorkerResponse.Type;
    try {
      const pathBase64 = Buffer.from(path, "utf16le").toString("base64");
      const result = await withAclDeadline(
        async () => {
          const child = running ?? start();
          const stdout = reader;
          if (stdout === undefined) throw new TypeError("Private file ACL worker stdout is unavailable.");
          await child.stdin.write(`${JSON.stringify({ id, operation, pathBase64 })}\n`);
          await child.stdin.flush();
          return Promise.race([
            readLine(stdout, lineState).then((line) => ({ kind: "response" as const, line })),
            child.exited.then((exitCode) => ({ kind: "exit" as const, exitCode })),
          ]);
        },
        running === undefined ? coldStartTimeoutMs : operationTimeoutMs,
      );
      if (result.kind === "exit")
        throw new TypeError(`Private file ACL worker exited with ${result.exitCode}.`);
      response = decodeResponse(JSON.parse(result.line));
      if (response.id !== id) throw new TypeError("Private file ACL worker answered another request.");
    } catch (cause) {
      await closeProcess();
      throw cause;
    }
    // A refusal is an answer: the process stays usable, and starting another takes longer than a probe allows.
    if (operation === "verify-directory" && "inherited" in response) throw new InheritedDirectoryAclError();
    if (!response.ok) throw new TypeError("Private file ACL worker rejected the request.");
  };

  const run = (operation: WorkerOperation, path: string): Promise<void> => {
    if (closed) return Promise.reject(new TypeError("Private file ACL worker is closed."));
    const current = queue.then(() => execute(operation, path));
    queue = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  };

  return {
    enforce: (path: string, kind?: "directory") =>
      run(kind === "directory" ? "enforce-directory" : "enforce", path),
    verify: (path: string, kind?: "directory") =>
      run(kind === "directory" ? "verify-directory" : "verify", path),
    close: async () => {
      closed = true;
      // The process is already killed, so a slow exit must not fail the command that is finishing.
      await closeProcess().then(
        () => queue,
        () => undefined,
      );
    },
  };
};

export const bunPrivateFileAccessSpawn: PrivateFileAccessSpawn = (command, options) => {
  const child = Bun.spawn([...command], {
    env: { ...options.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  return child;
};
