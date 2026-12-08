type PtyChild = {
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly terminal: { close(): void } | undefined;
  kill(signal: "SIGKILL"): void;
};

type PtyOptions = {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onChunk?: (chunk: Uint8Array, elapsedMs: number) => void;
};

type PtyCallbacks = {
  readonly data: (chunk: Uint8Array) => void;
  readonly exit: () => void;
};

type PtySpawn = (options: PtyOptions, callbacks: PtyCallbacks) => PtyChild;

const spawnPty: PtySpawn = (options, callbacks) =>
  Bun.spawn({
    cmd: [...options.cmd],
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: 80,
      rows: 24,
      data: (_terminal, chunk) => callbacks.data(chunk),
      // Bun reports Linux PTY EOF as a read error; the child exit code is authoritative.
      exit: () => callbacks.exit(),
    },
  });

const bounded = async <T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Capture every PTY byte, failing instead of returning incomplete output if EOF never arrives. */
export const capturePty = async (
  options: PtyOptions,
  {
    spawn = spawnPty,
    processTimeoutMs = 60_000,
    drainTimeoutMs = 2_000,
  }: {
    readonly spawn?: PtySpawn;
    readonly processTimeoutMs?: number;
    readonly drainTimeoutMs?: number;
  } = {},
) => {
  const chunks: Uint8Array[] = [];
  const drained = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<never>();
  let callbackFailure: Error | undefined;
  // A callback can fail during spawn, before the exit/drain races are attached.
  void failed.promise.catch(() => undefined);
  const start = performance.now();
  const child = spawn(options, {
    data: (chunk) => {
      try {
        chunks.push(chunk);
        options.onChunk?.(chunk, performance.now() - start);
      } catch (cause) {
        callbackFailure ??= new Error("PTY data callback failed", { cause });
        failed.reject(callbackFailure);
      }
    },
    exit: () => drained.resolve(),
  });
  try {
    if (child.terminal === undefined) throw new Error("PTY spawn did not attach a terminal");
    const exited = child.exited.then((code) => ({ code, durationMs: performance.now() - start }));
    const result = await bounded(
      Promise.race([exited, failed.promise]),
      processTimeoutMs,
      "PTY child did not exit before the timeout",
    );
    await bounded(
      Promise.race([drained.promise, failed.promise]),
      drainTimeoutMs,
      "PTY output did not drain after child exit; capture is incomplete",
    );
    if (callbackFailure !== undefined) throw callbackFailure;
    return { ...result, output: Buffer.concat(chunks).toString() };
  } finally {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } finally {
      try {
        child.terminal?.close();
      } finally {
        await bounded(child.exited, drainTimeoutMs, "PTY child did not exit during cleanup");
      }
    }
  }
};
