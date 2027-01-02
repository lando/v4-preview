import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appCommandCachePath } from "@lando/engine/cache/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import type { LandoEvent } from "@lando/sdk/services";
import { runCli } from "../../src/cli/index.ts";
import { createCatalogFixture } from "./fixtures/catalog-fixture.ts";

test.each([
  { command: ["db:export", "-"], stream: "stderr" },
  { command: ["db:export", "--", "-"], stream: "stderr" },
  { command: ["db:export", "--service", "x", "-"], stream: "stderr" },
  { command: ["db:export", "--service", "-"], stream: "stdout" },
  { command: ["db:import", "-"], stream: "stdout" },
  { command: ["db:import", "--", "-"], stream: "stdout" },
  { command: ["app:logs", "--", "-"], stream: "stdout" },
  { command: ["exec", "web", "printf", "--format=yaml", "--", "x"], stream: "stdout" },
  { command: ["external:dump", "--", "-"], stream: "stderr" },
  { command: ["external:dump", "-", "--format=json"], stream: "stderr", trailingFormat: true },
] as const)("routes leading selection errors for $command to $stream", async (row) => {
  const { command, stream } = row;
  const root = await mkdtemp(join(tmpdir(), "lando-failure-output-stdio-"));
  try {
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    await runCli({
      rootUrl: "",
      argv: [...("trailingFormat" in row ? [] : ["--format=json"]), "--log-level=bogus", ...command],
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

test("a leading refusal reads wrapper output intent without loading plugins or rebuilding the index", async () => {
  const f = await createCatalogFixture();
  try {
    await f.install("@example/trapped", [{ id: "trap:inspect", summary: "Plugin import trap." }]);
    const marker = join(f.root, "imported.marker");
    await writeFile(
      join(f.root, ".lando/plugins/@example-trapped/index.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported");`,
    );
    await f.approve();
    await f.landofile("tooling:\n  wrapped:\n    service: :host\n    cmd: echo wrapper\n    wrapper: true\n");
    const cachePath = appCommandCachePath(
      f.env.LANDO_USER_CACHE_ROOT,
      "catalog-fixture",
      await realpath(f.root),
    );
    const io = createBufferedRendererIO();
    const codes: number[] = [];
    const events: LandoEvent[] = [];
    await runCli({
      rootUrl: "",
      argv: ["--renderer=bogus", "wrapped", "--format=json"],
      context: {
        cwd: f.root,
        env: f.env,
        io,
        setExitCode: (code) => {
          codes.push(code);
        },
        observeEvent: (event) => {
          events.push(event);
        },
      },
    });
    expect(codes).toEqual([2]);
    expect(JSON.parse(io.stdout())).toMatchObject({
      ok: false,
      command: "cli:renderer-selection",
      error: { _tag: "RendererSelectionError", value: "bogus", source: "flag" },
    });
    expect(io.stderr()).toBe("");
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await Bun.file(cachePath).exists()).toBe(false);
    expect(events).toEqual([]);
  } finally {
    await f.cleanup();
  }
});
