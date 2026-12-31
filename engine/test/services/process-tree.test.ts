import { expect, test } from "bun:test";
import { ProcessTimeoutError } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { layer } from "../../src/services/process-runner.ts";
import { killProcessTree, registerDetachedProcess } from "../../src/services/process-tree.ts";

test.skipIf(process.platform === "win32")(
  "stopping an exited, unreaped process group is harmless",
  async () => {
    const child = Bun.spawn(["/usr/bin/true"], { detached: true });
    try {
      // Stay synchronous so Bun cannot reap the child before we signal its group.
      const deadline = performance.now() + 2000;
      let state = "";
      do {
        const ps = Bun.spawnSync(["/bin/ps", "-o", "state=", "-p", String(child.pid)]);
        state = ps.stdout.toString().trim();
      } while (!state.startsWith("Z") && performance.now() < deadline);
      expect(state).toMatch(/^Z/u);
      expect(() => killProcessTree(child.pid, "SIGTERM")).not.toThrow();
      expect(() => killProcessTree(child.pid, "SIGKILL")).not.toThrow();
    } finally {
      await child.exited;
    }
  },
);

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ESRCH") return false;
    throw cause;
  }
};

for (const mode of ["interrupt", "timeout"] as const) {
  test.skipIf(process.platform === "win32")(
    `issue #2014: captured ${mode} kills the child and its SIGTERM-resistant descendant`,
    async () => {
      const ready = Promise.withResolvers<readonly number[]>();
      const controller = new AbortController();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          ready.resolve((await request.text()).split(",").map(Number));
          return new Response("ready");
        },
      });
      const descendant = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); await fetch(${JSON.stringify(server.url.href)}, { method: "POST", body: [process.ppid, process.pid].join(",") });`;
      const completion = Effect.runPromiseExit(
        Effect.flatMap(ProcessRunner, (runner) =>
          runner.run({
            cmd: process.execPath,
            args: [
              "-e",
              `process.on("SIGTERM", () => {}); const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(descendant)}], { stdout: "inherit", stderr: "inherit" }); await child.exited;`,
            ],
            capture: true,
            ...(mode === "timeout" ? { timeoutMs: 1000 } : {}),
          }),
        ).pipe(Effect.provide(layer)),
        { signal: controller.signal },
      );
      let pids: readonly number[] = [];
      try {
        pids = await Effect.runPromise(Effect.promise(() => ready.promise).pipe(Effect.timeout("3 seconds")));
        expect(pids).toHaveLength(2);
        expect(pids.every(isAlive)).toBe(true);
        if (mode === "interrupt") controller.abort();
        const exit = await Effect.runPromise(
          Effect.promise(() => completion).pipe(Effect.timeout("3 seconds")),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit) && mode === "timeout") {
          const error = Cause.findErrorOption(exit.cause);
          expect(error._tag === "Some" && error.value instanceof ProcessTimeoutError).toBe(true);
        }
        const deadline = performance.now() + 2000;
        while (pids.some(isAlive) && performance.now() < deadline) await Bun.sleep(10);
        expect(pids.filter(isAlive)).toEqual([]);
      } finally {
        controller.abort();
        for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
        await server.stop(true);
      }
    },
    8000,
  );
}

test.skipIf(process.platform === "win32")("inherited stdin keeps the parent's process group", async () => {
  const result = await Effect.runPromise(
    Effect.flatMap(ProcessRunner, (runner) =>
      runner.run({
        cmd: "sh",
        args: ["-c", "ps -o pgid= -p $$; ps -o pgid= -p $PPID"],
        capture: true,
        inheritStdin: true,
      }),
    ).pipe(Effect.provide(layer)),
  );
  const groups = result.stdout.trim().split(/\s+/u);
  expect(groups).toHaveLength(2);
  expect(groups[0]).toBe(groups[1]);
});

test.skipIf(process.platform === "win32")("streaming runs keep the parent's process group", async () => {
  const result = await Effect.runPromise(
    Effect.flatMap(ProcessRunner, (runner) =>
      runner.run({ cmd: "sh", args: ["-c", "ps -o pgid= -p $$; ps -o pgid= -p $PPID"] }),
    ).pipe(Effect.provide(layer)),
  );
  const groups = result.stdout.trim().split(/\s+/u);
  expect(groups).toHaveLength(2);
  expect(groups[0]).toBe(groups[1]);
});

test("the host exit listener is active only while detached children remain", async () => {
  const baseline = process.listenerCount("exit");
  const register = () => {
    const { promise: exited, resolve } = Promise.withResolvers<number>();
    registerDetachedProcess({
      exited,
      exitCode: 0,
      signalCode: null,
      get pid(): never {
        throw new Error("A finished child has no signalable PID");
      },
    });
    return () => {
      resolve(0);
      return exited;
    };
  };

  const finishFirst = register();
  const finishSecond = register();
  const overlapping = process.listenerCount("exit");
  await finishFirst();
  const remaining = process.listenerCount("exit");
  await finishSecond();
  const drained = process.listenerCount("exit");
  const finishThird = register();
  const rearmed = process.listenerCount("exit");
  await finishThird();

  expect(overlapping).toBe(baseline + 1);
  expect(remaining).toBe(baseline + 1);
  expect(drained).toBe(baseline);
  expect(rearmed).toBe(baseline + 1);
  expect(process.listenerCount("exit")).toBe(baseline);
});

test.skipIf(process.platform === "win32")("early host exit kills its registered detached child", async () => {
  const runner = JSON.stringify(new URL("../../src/services/process-runner.ts", import.meta.url).pathname);
  const program = `
    import { Effect } from "effect";
    import { ProcessRunner } from "@lando/sdk/services";
    import { layer } from ${runner};
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
      process.stdout.write(await request.text());
      process.exit(23);
    }});
    await Effect.runPromise(Effect.flatMap(ProcessRunner, runner => runner.run({
      cmd: process.execPath,
      args: ["-e", 'setInterval(() => {}, 1000); void fetch(' + JSON.stringify(server.url.href) + ', { method: "POST", body: String(process.pid) }).catch(cause => String(cause)); await new Promise(() => {});'],
      capture: true,
    })).pipe(Effect.provide(layer)));
  `;
  const host = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe", stderr: "pipe" });
  const output = new Response(host.stdout).text();
  const errors = new Response(host.stderr).text();
  let pid: number | undefined;
  try {
    const code = await Effect.runPromise(Effect.promise(() => host.exited).pipe(Effect.timeout("3 seconds")));
    expect(code, await errors).toBe(23);
    pid = Number(await output);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    const deadline = performance.now() + 2000;
    while (isAlive(pid) && performance.now() < deadline) await Bun.sleep(10);
    expect(isAlive(pid)).toBe(false);
  } finally {
    if (host.exitCode === null) host.kill("SIGKILL");
    await host.exited;
    if (pid !== undefined && Number.isInteger(pid) && pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
  }
});
