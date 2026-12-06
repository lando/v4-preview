import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import corePackage from "../../package.json";

const probe = join(import.meta.dir, "fixtures/cli-timer-probe.ts");
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-cli-timers-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (argv: readonly string[], tty = false) => {
  const cmd = [process.execPath, probe, ...argv];
  const env = {
    ...process.env,
    CI: "",
    TERM: "xterm-256color",
    LANDO_USER_CONF_ROOT: join(root, "config"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
  };
  const options = { cmd, env, cwd: root, timeout: 60_000 };
  if (tty) {
    const chunks: Uint8Array[] = [];
    const drained = Promise.withResolvers<void>();
    const child = Bun.spawn({
      ...options,
      terminal: {
        cols: 80,
        rows: 24,
        data: (_, chunk) => chunks.push(chunk),
        exit: () => drained.resolve(),
      },
    });
    const [code] = await Promise.all([child.exited, drained.promise]);
    return { code, output: Buffer.concat(chunks).toString() };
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
  const appName = `timer-probe-${mode}`;
  for (const [args, marker] of [
    [["version", "--renderer=lando"], corePackage.version],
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
