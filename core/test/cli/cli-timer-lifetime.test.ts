import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { displayVersion } from "@lando/engine/version";

import { TTY_OVERHEAD_COMMAND, measureDispatch } from "../../../scripts/bench-tty-renderer-overhead.ts";
import { capturePty } from "../../../scripts/pty-capture.ts";

const probe = join(import.meta.dir, "fixtures/cli-timer-probe.ts");
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-cli-timers-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const isolatedEnv = () => ({
  ...process.env,
  CI: "",
  TERM: "xterm-256color",
  LANDO_USER_CONF_ROOT: join(root, "config"),
  LANDO_USER_DATA_ROOT: join(root, "data"),
  LANDO_USER_CACHE_ROOT: join(root, "cache"),
});

const run = async (argv: readonly string[], tty = false) => {
  const cmd = [process.execPath, probe, ...argv];
  const options = { cmd, env: isolatedEnv(), cwd: root, timeout: 60_000 };
  if (tty) {
    const { code, output } = await capturePty(options);
    return { code, output };
  }
  const child = Bun.spawn({ ...options, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, output: stdout + stderr };
};

test("the timer probe reports only outstanding referenced handles and their creation sites", async () => {
  const { code, output } = await run(["--probe-control"]);
  expect(code).toBe(1);
  expect(output.match(/Error: Outstanding setTimeout/g)).toHaveLength(1);
  expect(output.match(/Error: Outstanding setInterval/g)).toHaveLength(1);
  expect(output).toContain("cli-timer-probe.ts");
});

for (const tty of [false, true]) {
  const mode = tty ? "pty" : "pipe";
  test.skipIf(tty && process.platform === "win32")(
    `source CLI exits promptly after the renderer's last output (${mode})`,
    async () => {
      // Include the entry point's keep-alive and handles outside the timer probe.
      // Leave room for scheduler noise while catching the original two-second stall.
      const timing = await measureDispatch({
        cmd: [process.execPath, join(import.meta.dir, "../../bin/lando.ts"), ...TTY_OVERHEAD_COMMAND],
        cwd: root,
        env: isolatedEnv(),
        tty,
      });
      expect(timing.lastOutputToExitMs).toBeLessThan(1_000);
    },
    65_000,
  );
  const appName = `timer-probe-${mode}`;
  for (const [args, marker] of [
    [TTY_OVERHEAD_COMMAND, displayVersion()],
    [["recipes", "list", "--renderer=plain"], "node-postgres"],
    [["init", "--recipe", "lamp", `--name=${appName}`, "--yes"], "Render recipe files"],
  ] as const) {
    test.skipIf(tty && process.platform === "win32")(
      `${args[0]} settles with no referenced timers (${mode})`,
      async () => {
        const { code, output } = await run(args, tty);
        expect(code, output).toBe(0);
        expect(output).toContain(marker);
      },
      65_000,
    );
  }
}
