import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect } from "effect";
import { runCli } from "../../src/cli/run.ts";

/** A TypeScript Landofile that appends one line to `marker` each time Lando evaluates it. */
const countingLandofile = (marker: string) =>
  [
    `const seen = await Bun.file(${JSON.stringify(marker)}).exists() ? await Bun.file(${JSON.stringify(marker)}).text() : "";`,
    `await Bun.write(${JSON.stringify(marker)}, seen + "read\\n");`,
    'export default { name: "help-read", commandAliases: { custom: { ver: "meta:version" } } };',
    "",
  ].join("\n");

test("inert native commands and leading flag failures never evaluate project TypeScript", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-inert-project-help-"));
  try {
    const app = join(root, "app");
    const marker = join(root, "evaluations");
    await Bun.write(join(app, ".lando.ts"), countingLandofile(marker));
    const env = {
      ...process.env,
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
    };
    for (const [argv, expected] of [
      [["meta:version"], 0],
      [["--version"], 0],
      [["meta:config", "--help"], 0],
      [["help", "meta:version"], 0],
      [["--format=invalid", "ver"], 2],
      [["help", "ver", "--format=json"], 1],
    ] as const) {
      const io = createBufferedRendererIO();
      const statuses: number[] = [];
      await runCli({
        argv,
        rootUrl: "",
        context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
      });
      expect({ argv, status: statuses.at(-1) ?? 0 }).toEqual({ argv, status: expected });
      expect(await Bun.file(marker).exists()).toBe(false);
      if (expected === 1) expect(io.stdout() + io.stderr()).toContain("HostApprovalRequiredError");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  { index: "stale", argv: ["version", "--help"] },
  { index: "stale", argv: ["help", "version"] },
  { index: "missing", argv: ["version", "--help"] },
  { index: "missing", argv: ["help", "version"] },
] as const)(
  "Given a $index index, when `lando $argv` asks for a remappable alias's help, then the app's alias policy is read once",
  async ({ index, argv }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-help-policy-read-"));
    try {
      // Given an app whose Landofile binds `ver` to meta:version, with no index or one built before that
      const app = join(root, "app");
      const marker = join(root, "evaluations");
      const env = {
        ...process.env,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
      };
      await Bun.write(join(app, ".lando.yml"), "name: help-read\n");
      if (index === "stale")
        await Effect.runPromise(
          writeAppCommandCacheStrict({
            env,
            landofile: { name: "help-read" },
            entries: [],
            cwd: app,
            cacheRoot: env.LANDO_USER_CACHE_ROOT,
          }),
        );
      await rm(join(app, ".lando.yml"));
      await writeFile(join(app, ".lando.ts"), countingLandofile(marker));
      const io = createBufferedRendererIO();
      const statuses: number[] = [];

      // When
      await runCli({
        argv: ["--trust-project", ...argv, "--format=json"],
        rootUrl: "",
        context: { cwd: app, env, io, setExitCode: (code) => statuses.push(code) },
      });

      // Then help names the binding the one read found, and the Landofile was evaluated once
      expect({ failures: statuses.filter((code) => code !== 0), stderr: io.stderr() }).toEqual({
        failures: [],
        stderr: "",
      });
      const target = JSON.parse(io.stdout()).result.target;
      expect(target).toMatchObject({
        canonicalId: "meta:version",
        typeable: "ver",
        resolution: { typed: "version", kind: "alias", fixed: false },
      });
      expect(await Bun.file(marker).text()).toBe("read\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
