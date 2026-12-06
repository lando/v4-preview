import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { runCli } from "../../src/cli/index.ts";

test.each([
  { command: ["db:export", "-"], stream: "stderr" },
  { command: ["db:export", "--", "-"], stream: "stderr" },
  { command: ["db:export", "--service", "x", "-"], stream: "stderr" },
  { command: ["db:export", "--service", "-"], stream: "stdout" },
  { command: ["db:import", "-"], stream: "stdout" },
  { command: ["db:import", "--", "-"], stream: "stdout" },
  { command: ["app:logs", "--", "-"], stream: "stdout" },
  { command: ["external:dump", "--", "-"], stream: "stderr" },
] as const)("routes leading selection errors for $command to $stream", async ({ command, stream }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-failure-output-stdio-"));
  try {
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    await runCli({
      rootUrl: "",
      argv: ["--format=json", "--log-level=bogus", ...command],
      context: {
        cwd: root,
        env: {
          LANDO_USER_CONF_ROOT: join(root, "conf"),
          LANDO_USER_DATA_ROOT: join(root, "data"),
          LANDO_USER_CACHE_ROOT: join(root, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
        },
        io,
        setExitCode: (code) => {
          codes.push(code);
        },
      },
    });
    expect(codes).toEqual([2]);
    expect(JSON.parse(io[stream]())).toMatchObject({ ok: false, error: { _tag: "LogLevelSelectionError" } });
    expect(io[stream === "stdout" ? "stderr" : "stdout"]()).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
