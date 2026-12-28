import { expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempLockDir } from "./native-lock-support.ts";

type Mode = "exclusive" | "shared";
type Action = "hold" | "probe" | "core-probe" | "read-registry";
type Target = {
  readonly key?: string;
  readonly plugin?: string;
  readonly mode?: Mode;
  readonly transition?: true;
};

const start = (userDataRoot: string, action: Action, target: Target) => {
  const held = Promise.withResolvers<unknown>();
  const interrupted = Promise.withResolvers<unknown>();
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures", "plugin-lock-process.ts"),
      userDataRoot,
      target.plugin ?? "plugin-a",
      target.key ?? "workspace",
      action,
      target.mode ?? "",
      ...(target.transition === true ? ["transition"] : []),
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      ipc: (message: unknown) => {
        if (message === "held") held.resolve(message);
        if (message === "interrupted") interrupted.resolve(message);
      },
    },
  );
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 8_000);
  const result = Promise.all([
    child.exited.finally(() => clearTimeout(watchdog)),
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const awaitSignal = (signal: Promise<unknown>, name: string) => {
    const timeout = AbortSignal.timeout(4_000);
    return Promise.race([
      signal,
      result.then(([code, stdout, stderr]) => {
        throw new Error(`Plugin lock process exited (${code}) before ${name}:\n${stdout}${stderr}`);
      }),
      new Promise<never>((_, reject) => {
        timeout.addEventListener(
          "abort",
          () => reject(new Error(`Plugin lock process did not report ${name}`)),
          { once: true },
        );
      }),
    ]);
  };
  return {
    child,
    result,
    held: () => awaitSignal(held.promise, "held"),
    interrupt: () => {
      const settled = awaitSignal(interrupted.promise, "interrupted");
      child.send("interrupt");
      return settled;
    },
  };
};

const withProcesses = async (
  run: (processes: {
    readonly hold: (target?: Target) => Promise<ReturnType<typeof start>>;
    readonly probe: (target?: Target) => Promise<unknown>;
    readonly coreProbe: (target?: Target) => Promise<unknown>;
    readonly readRegistry: (target?: Target) => Promise<unknown>;
  }) => Promise<void>,
) => {
  const root = await tempLockDir();
  const children: ReturnType<typeof start>[] = [];
  try {
    const canonical = await realpath(root);
    const spawn = (action: Action, target: Target) => {
      const process = start(canonical, action, target);
      children.push(process);
      return process;
    };
    const runOneShot = async (action: Exclude<Action, "hold">, target: Target = {}) => {
      const contender = spawn(action, target);
      const [exitCode, stdout, stderr] = await contender.result;
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const output: unknown = JSON.parse(stdout);
      return output;
    };
    await run({
      hold: async (target = {}) => {
        const holder = spawn("hold", target);
        await holder.held();
        return holder;
      },
      probe: (target = {}) => runOneShot("probe", target),
      coreProbe: (target = {}) => runOneShot("core-probe", target),
      readRegistry: (target = {}) => runOneShot("read-registry", target),
    });
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
    try {
      await Promise.all(children.map(({ result }) => result));
    } finally {
      await removeDir(root);
    }
  }
};

const timedOut = {
  outcome: "failed",
  tag: "StateStoreError",
  reason: "lock",
  lockFailure: "timeout",
  timeoutMs: 0,
  resource: "the workspace",
};

test("two plugin readers coexist and either reader excludes a nonblocking writer", async () => {
  await withProcesses(async ({ hold, probe }) => {
    const first = await hold({ mode: "shared" });
    expect(await probe({ mode: "exclusive" })).toEqual(timedOut);
    const second = await hold({ mode: "shared" });
    expect(await probe({ mode: "exclusive" })).toEqual(timedOut);

    first.child.stdin.end();
    expect((await first.result)[0]).toBe(0);
    expect(await probe()).toEqual(timedOut);

    second.child.stdin.end();
    expect((await second.result)[0]).toBe(0);
    expect(await probe()).toEqual({ outcome: "acquired" });
  });
}, 15_000);

test("a default plugin writer excludes readers and writers only in its namespace and key", async () => {
  await withProcesses(async ({ hold, probe, coreProbe }) => {
    await hold();
    expect(await probe({ mode: "shared" })).toEqual(timedOut);
    expect(await probe({ mode: "exclusive" })).toEqual(timedOut);
    expect(await probe()).toEqual(timedOut);
    expect(await probe({ key: "other-workspace" })).toEqual({ outcome: "acquired" });
    expect(await probe({ plugin: "plugin-b" })).toEqual({ outcome: "acquired" });
    expect(await coreProbe()).toEqual({ outcome: "acquired" });
  });
}, 15_000);

test.each(["shared", "exclusive"] as const)(
  "interrupting a plugin %s body releases its lock while the process is still alive",
  async (mode) => {
    await withProcesses(async ({ hold, probe }) => {
      const owner = await hold({ mode });
      expect(await probe()).toEqual(timedOut);
      await owner.interrupt();
      expect(await probe()).toEqual({ outcome: "acquired" });
      expect(owner.child.exitCode).toBeNull();
      owner.child.stdin.end();
      expect((await owner.result)[0]).toBe(0);
    });
  },
  15_000,
);

test.each(["shared", "exclusive"] as const)(
  "a plugin writer can take the lock after a %s holder process is killed",
  async (mode) => {
    await withProcesses(async ({ hold, probe }) => {
      const owner = await hold({ mode });
      expect(await probe()).toEqual(timedOut);
      owner.child.kill("SIGKILL");
      expect((await owner.result)[0]).not.toBe(0);
      expect(await probe()).toEqual({ outcome: "acquired" });
    });
  },
  15_000,
);

test("a long-running plugin operation lock stays separate from short advisory registry transitions", async () => {
  await withProcesses(async ({ hold, probe, readRegistry }) => {
    const owner = await hold({ mode: "exclusive", transition: true });
    // While the operation lock is held, the registry bucket was transitioned and remains readable,
    // while another process still observes the operation lock contended without any durable busy bit.
    expect(await readRegistry()).toEqual({ outcome: { state: "creating", step: 1 } });
    expect(await probe({ mode: "shared" })).toEqual(timedOut);
    expect(await probe({ mode: "exclusive" })).toEqual(timedOut);

    owner.child.stdin.end();
    expect((await owner.result)[0]).toBe(0);
    expect(await readRegistry()).toEqual({ outcome: { state: "running", step: 2 } });
    expect(await probe({ mode: "exclusive" })).toEqual({ outcome: "acquired" });
  });
}, 15_000);
