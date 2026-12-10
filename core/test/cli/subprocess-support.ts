import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const sourceCli = resolve(import.meta.dirname, "../../bin/lando.ts");

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// The cold cache cases took at most 1.13 s per spawn across five local runs.
// Allow about 10x that for loaded CI runners, plus setup/diagnostic/cleanup time.
export const SOURCE_CLI_DEADLINE_MS = 12_000;
export const sourceCliTestTimeout = (spawns: number): number => spawns * SOURCE_CLI_DEADLINE_MS + 3_000;

type ProcessFixture = {
  readonly root: string;
  /**
   * Defaults to the live `process.env`. Bun's own spawn default is the environment at process
   * start, which lacks the isolated Lando roots the test preload sets afterwards.
   */
  readonly env?: Record<string, string | undefined> | undefined;
  readonly deadlineMs?: number;
};

export interface RouterFixture {
  readonly root: string;
  readonly cacheRoot: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

export const makeFixture = async (name: string): Promise<RouterFixture> => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), `lando-tooling-router-${name}-`));
  const root = join(fixtureRoot, "app");
  const cacheRoot = join(fixtureRoot, "cache");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, ".lando.yml"), `name: router-${name}\n`);
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  return {
    root,
    cacheRoot,
    env: {
      ...inheritedEnv,
      PATH: "/no-such-path",
      LANDO_USER_CACHE_ROOT: cacheRoot,
      LANDO_USER_DATA_ROOT: join(fixtureRoot, "data"),
      LANDO_USER_CONF_ROOT: join(fixtureRoot, "conf"),
    },
    cleanup: () => rm(fixtureRoot, { recursive: true, force: true }),
  };
};

const capture = (stream: ReadableStream<Uint8Array>, signal: AbortSignal) => {
  const decoder = new TextDecoder();
  let text = "";
  const done = stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        text += decoder.decode(chunk, { stream: true });
      },
    }),
    { signal },
  );
  return { done, text: () => text + decoder.decode() };
};

const captureProcessTree = (pid: number): string => {
  if (process.platform !== "linux") return "(not available on this host)";
  // The CLI starts in a private session, so this also finds descendants whose parent already exited.
  try {
    const tree = Bun.spawnSync(["ps", "-s", String(pid), "-o", "pid,ppid,etime,stat,cmd", "--forest"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 750,
      killSignal: "SIGKILL",
    });
    return tree.success ? tree.stdout.toString() : `ps failed (${tree.exitCode}): ${tree.stderr.toString()}`;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return `ps failed: ${error.message}`;
  }
};

const killProcess = (proc: { readonly pid: number; kill(signal: NodeJS.Signals): void }): string => {
  try {
    try {
      if (process.platform === "linux") process.kill(-proc.pid, "SIGKILL");
    } finally {
      proc.kill("SIGKILL");
    }
    return "";
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return "code" in error && error.code === "ESRCH" ? "" : `\nCleanup failed: ${error.message}`;
  }
};

export const runProcess = async (
  command: ReadonlyArray<string>,
  fixture: ProcessFixture,
): Promise<RunResult> => {
  const started = performance.now();
  const proc = Bun.spawn({
    cmd: [...command],
    cwd: fixture.root,
    env: fixture.env ?? { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: process.platform === "linux",
  });
  const streams = new AbortController();
  const stdout = capture(proc.stdout, streams.signal);
  const stderr = capture(proc.stderr, streams.signal);
  const completed = Promise.all([proc.exited, stdout.done, stderr.done]);
  const captured = completed.then(
    ([exitCode]) => ({ kind: "exit", exitCode }) as const,
    (error: unknown) => ({ kind: "capture-error", error }) as const,
  );
  const expired = { kind: "deadline" } as const;
  const deadlineMs = fixture.deadlineMs ?? 20_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      captured,
      new Promise<typeof expired>((resolve) => {
        timer = setTimeout(() => resolve(expired), deadlineMs);
      }),
    ]);
    const elapsed = Math.round(performance.now() - started);
    let reason: string;
    switch (outcome.kind) {
      case "exit":
        return { exitCode: outcome.exitCode, stdout: stdout.text(), stderr: stderr.text() };
      case "capture-error":
        reason = `Child output capture failed after ${elapsed}ms: ${String(outcome.error)}`;
        break;
      case "deadline":
        reason = `Child exceeded its ${deadlineMs}ms deadline after ${elapsed}ms`;
        break;
    }
    const tree = captureProcessTree(proc.pid);
    const cleanup = killProcess(proc);
    // A detached grandchild can keep the pipe open even after the CLI exits.
    await Promise.race([Promise.allSettled([proc.exited, stdout.done, stderr.done]), Bun.sleep(1_000)]);
    throw new Error(
      `${reason}: ${JSON.stringify(command)}\n` +
        `Process tree:\n${tree}\nstdout:\n${stdout.text()}\nstderr:\n${stderr.text()}${cleanup}`,
    );
  } finally {
    clearTimeout(timer);
    streams.abort();
  }
};

export const runSource = (
  fixture: ProcessFixture,
  argv: ReadonlyArray<string>,
  bunArgs: ReadonlyArray<string> = [],
): Promise<RunResult> => runProcess([process.execPath, ...bunArgs, sourceCli, ...argv], fixture);

export const lastEnvelope = (output: string): Record<string, unknown> => {
  const line = output
    .split("\n")
    .map((entry) => entry.trim())
    .findLast((entry) => entry.startsWith("{") && entry.endsWith("}"));
  if (line === undefined) throw new Error(`No JSON envelope in output: ${output.slice(0, 200)}`);
  const parsed: unknown = JSON.parse(line);
  if (parsed === null || typeof parsed !== "object") throw new Error("Expected a JSON object envelope");
  const record = Object.fromEntries(Object.entries(parsed));
  // Streaming commands wrap the terminal envelope in a result frame.
  const frame = record._tag === "result" ? record.envelope : undefined;
  return frame !== null && typeof frame === "object" ? Object.fromEntries(Object.entries(frame)) : record;
};
