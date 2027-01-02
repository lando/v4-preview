import { resolve } from "node:path";

const runTaskkill = async (cmd: string[]) => {
  const taskkill = Bun.spawn({
    cmd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([
    taskkill.exited,
    new Response(taskkill.stdout).text(),
    new Response(taskkill.stderr).text(),
  ]);
};

export const terminateWindowsProcessTree = async (
  proc: Pick<Bun.Subprocess, "pid" | "exited">,
  taskkill = runTaskkill,
): Promise<void> => {
  const pid = String(proc.pid);
  const [exitCode, stdout, stderr] = await taskkill(["taskkill.exe", "/PID", pid, "/T", "/F"]);
  if (exitCode === 0) return;

  // taskkill can report failure while winpty is exiting. Its subprocess handle tracks the original child.
  const { promise: deadline, resolve: expire } = Promise.withResolvers<false>();
  const timeout = setTimeout(expire, 500, false);
  const childExited = await Promise.race([proc.exited.then(() => true), deadline]).finally(() =>
    clearTimeout(timeout),
  );
  if (childExited) return;
  throw new Error(
    `Failed to terminate Windows PTY process tree ${pid} (exit ${exitCode}): ${stderr}${stdout}`,
  );
};

const closeSpawnStdin = async (proc: { readonly stdin: { end(): unknown } }): Promise<void> => {
  try {
    await proc.stdin.end();
  } catch {
    // Already closed when the child exited or was taskkilled.
  }
};

const promptPollMs = 20;
const promptPollAttempts = 500;

const waitForPromptOrExit = async (isReady: () => boolean): Promise<boolean> => {
  for (let attempt = 0; attempt < promptPollAttempts; attempt += 1) {
    if (isReady()) return true;
    await Bun.sleep(promptPollMs);
  }
  return isReady();
};

export const runPrompt = async (
  command: ReadonlyArray<string>,
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<string> => {
  let output = "";
  let exited = false;
  const markExited = () => {
    exited = true;
  };
  const isReady = () => exited || output.includes("╭") || output.includes("(value or index):");
  let ready: boolean;
  if (process.platform === "win32") {
    const winpty = resolve(process.env.ProgramFiles ?? "C:/Program Files", "Git/usr/bin/winpty.exe");
    if (!(await Bun.file(winpty).exists())) throw new Error(`Missing Git for Windows PTY helper: ${winpty}`);
    const proc = Bun.spawn({
      cmd: [winpty, "-Xallow-non-tty", ...command, ...args],
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const consumeOutput = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      let text = "";
      for await (const chunk of stream) {
        const decoded = new TextDecoder().decode(chunk);
        text += decoded;
        output += decoded;
      }
      return text;
    };
    const stdout = consumeOutput(proc.stdout);
    const stderr = consumeOutput(proc.stderr);
    const completion = proc.exited.then(markExited);
    ready = await waitForPromptOrExit(isReady);
    try {
      if (!exited) await terminateWindowsProcessTree(proc);
    } catch (cause) {
      if (!exited) proc.kill();
      await proc.exited;
      await closeSpawnStdin(proc);
      throw cause;
    }
    await completion;
    await closeSpawnStdin(proc);
    output = `${await stdout}${await stderr}`;
  } else {
    const proc = Bun.spawn({
      cmd: [...command, ...args],
      cwd,
      env,
      terminal: {
        cols: 100,
        rows: 30,
        data: (_terminal, data) => {
          output += new TextDecoder().decode(data);
        },
      },
    });
    const completion = proc.exited.then(markExited);
    try {
      ready = await waitForPromptOrExit(isReady);
    } finally {
      proc.terminal?.close();
      if (!exited) proc.kill("SIGKILL");
      await completion;
    }
  }
  if (!ready) {
    throw new Error(
      `PTY command showed no prompt and did not exit within ${promptPollMs * promptPollAttempts} ms.`,
    );
  }
  return output.replaceAll("\r\n", "\n");
};
