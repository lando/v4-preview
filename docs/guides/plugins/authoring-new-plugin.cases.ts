import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case";

const lando = resolve(import.meta.dirname, "../../../core/bin/lando.ts");
const secret = "terminal-canary-4738";

export const cases: readonly GuideCase[] = [
  {
    id: "command-run-output-shared-terminal",
    reason: "Mask a sensitive command flag split across stdout and stderr on a shared terminal.",
    tags: ["plugins"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: ({ testDir }) =>
      Effect.promise(async () => {
        const plugin = join(testDir, ".lando", "plugins", "guide");
        const name = "@acme/lando-plugin-terminal";
        const id = "fixture:terminal";
        await mkdir(plugin, { recursive: true });
        await Promise.all([
          Bun.write(join(testDir, ".lando.yml"), "name: terminal-guide\n"),
          Bun.write(
            join(plugin, "..", "registry.json"),
            JSON.stringify({ [name]: { name, version: "1.0.0", path: plugin } }),
          ),
          Bun.write(
            join(plugin, "package.json"),
            JSON.stringify({
              landoPlugin: {
                name,
                version: "1.0.0",
                api: 4,
                entry: "index.ts",
                contributes: { commands: [{ id, summary: "Write to both terminal streams" }] },
              },
            }),
          ),
          Bun.write(
            join(plugin, "index.ts"),
            `import { Renderer } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
const spec = {
  id: ${JSON.stringify(id)},
  namespace: "fixture",
  bootstrap: "app",
  flags: { sample: { type: "string", required: true, sensitive: true } },
  resultSchema: Schema.Void,
  run: ({ flags }) => Effect.gen(function* () {
    const { output } = yield* Renderer;
    yield* output.stdout("sample " + flags.sample.slice(0, 8));
    yield* output.stderr(new TextEncoder().encode(flags.sample.slice(8) + " end-sample\\n"));
  }),
};
export const commands = new Map([[spec.id, async () => spec]]);
`,
          ),
        ]);

        let output = Buffer.alloc(0);
        const received = Promise.withResolvers<void>();
        const child = Bun.spawn({
          cmd: [process.execPath, "--no-env-file", lando, id, `--sample=${secret}`],
          cwd: testDir,
          env: {
            PATH: process.env.PATH,
            TERM: "xterm",
            LANDO_USER_CONF_ROOT: join(testDir, "config"),
            LANDO_USER_DATA_ROOT: join(testDir, "data"),
            LANDO_USER_CACHE_ROOT: join(testDir, "cache"),
            LANDO_SYSTEM_PLUGIN_ROOT: join(testDir, "plugins"),
          },
          terminal: {
            cols: 160,
            rows: 30,
            data: (_terminal, chunk) => {
              output = Buffer.concat([output, chunk]);
              if (output.includes(" end-sample")) received.resolve();
            },
          },
        });
        const timedOut = Promise.withResolvers<"timeout">();
        const deadline = setTimeout(() => timedOut.resolve("timeout"), 20_000);
        try {
          const exit = await Promise.race([child.exited, timedOut.promise]);
          expect(exit, output.toString()).toBe(0);
          expect(await Promise.race([received.promise, timedOut.promise]), output.toString()).toBeUndefined();
          expect(output.toString()).toContain("sample [redacted] end-sample");
          expect(output.toString()).not.toContain(secret);
        } finally {
          clearTimeout(deadline);
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          try {
            await child.exited;
          } finally {
            child.terminal?.close();
          }
        }
      }),
  },
];
