import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { runCli } from "../../src/cli/run.ts";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

const exampleUpgrade = {
  id: "fixture.example-env",
  reason: "The example app reads this setting.",
  appliesTo: { serviceTypes: ["nginx"] },
  changes: [{ op: "set", path: "environment.EXAMPLE", value: "1" }],
};
const conflictingUpgrade = {
  id: "fixture.other-env",
  reason: "Another app reads a different value.",
  changes: [{ op: "set", path: "environment.EXAMPLE", value: "2" }],
};

let root = "";
let app = "";
let provider: ReturnType<typeof makeScenarioProvider>;

const cli = async (
  argv: readonly string[],
  {
    isTTY = false,
    stdoutIsTTY = isTTY,
    env = {},
  }: {
    readonly isTTY?: boolean;
    readonly stdoutIsTTY?: boolean;
    readonly env?: Record<string, string>;
  } = {},
) => {
  const io = createBufferedRendererIO({ isTTY, stdoutIsTTY });
  let exitCode = 0;
  const { CI: _ci, ...inherited } = process.env;
  await runCli({
    argv,
    rootUrl: "",
    context: {
      cwd: app,
      env: {
        ...inherited,
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
        LANDO_PROVIDER: "test",
        ...env,
      },
      io,
      setExitCode: (code) => {
        exitCode = code;
      },
      providerRegistry: provider.layer,
      serviceLayers: [provider.hostServices],
    },
  });
  return { exitCode, stdout: io.stdout(), stderr: io.stderr() };
};

const linkPlugin = async (name: string, configUpgrades: readonly unknown[]) => {
  const directory = join(root, name);
  const manifest = { name, version: "1.0.0", api: 4, entry: "./index.ts", contributes: { configUpgrades } };
  await mkdir(directory, { recursive: true });
  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({ name, version: "1.0.0", type: "module", main: "./index.ts", landoPlugin: manifest }),
  );
  await Bun.write(
    join(directory, "index.ts"),
    `export const plugin = { name: ${JSON.stringify(name)}, manifest: ${JSON.stringify(manifest)} };\n`,
  );
  return cli(["meta:plugin:link", directory]);
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-upgrade-")));
  app = join(root, "app");
  provider = makeScenarioProvider();
  await Bun.write(join(app, ".lando.yml"), "name: upgrades\nservices:\n  web: # keep me\n    type: nginx\n");
});
afterEach(() => rm(root, { recursive: true, force: true }));

// The guide's `runCli` has no terminal, and a child it starts has no test provider, so these run here.
describe("the start notice", () => {
  const start = (options?: Parameters<typeof cli>[1], ...flags: readonly string[]) =>
    cli(["start", "--renderer=plain", ...flags], options);

  test("prints once at a terminal, and no other kind of run counts as showing it", async () => {
    await linkPlugin("fixture-upgrades", [exampleUpgrade]);
    for (const quiet of [
      await start({ isTTY: true }, "--format=json"),
      await start({ isTTY: true }, "--format=yaml"),
      await start({ isTTY: true, env: { CI: "true" } }),
      await start({ isTTY: false }),
      await start({ isTTY: true }, "--dry-run"),
    ]) {
      expect(quiet.exitCode, quiet.stderr).toBe(0);
      expect(quiet.stdout + quiet.stderr).not.toContain(exampleUpgrade.id);
    }
    const shown = await start({ isTTY: true });
    expect(shown.exitCode, shown.stderr).toBe(0);
    for (const text of [exampleUpgrade.reason, `lando app:config:upgrade ${exampleUpgrade.id}`, "--dismiss"])
      expect(shown.stderr).toContain(text);
    expect((await start({ isTTY: true })).stderr).not.toContain(exampleUpgrade.id);

    // A later upgrade gets its own notice, without the one already shown.
    await linkPlugin("fixture-later", [conflictingUpgrade]);
    const later = await start({ isTTY: true });
    expect(later.stderr).toContain(conflictingUpgrade.id);
    expect(later.stderr).not.toContain(exampleUpgrade.id);
  }, 60_000);

  test("prints for a start with a web report too", async () => {
    await linkPlugin("fixture-upgrades", [exampleUpgrade]);
    // The report opens a browser only when stdout is a terminal as well.
    const web = { isTTY: true, stdoutIsTTY: false };
    const shown = await start(web, "--web");
    expect(shown.exitCode, shown.stderr).toBe(0);
    expect(shown.stderr).toContain("Web report:");
    expect(shown.stderr).toContain(exampleUpgrade.id);
    expect((await start(web, "--web")).stderr).not.toContain(exampleUpgrade.id);
  }, 30_000);

  test("leaves a successful start alone when the upgrades cannot be read", async () => {
    await linkPlugin("fixture-one", [exampleUpgrade]);
    await linkPlugin("fixture-two", [exampleUpgrade]);
    const started = await start({ isTTY: true });
    expect(started.exitCode, started.stderr).toBe(0);
    expect(started.stderr).not.toContain(exampleUpgrade.id);
  }, 30_000);

  test("still prints, with a warning, when its state cannot be read", async () => {
    await linkPlugin("fixture-upgrades", [exampleUpgrade]);
    await Bun.write(join(root, "data", "config-upgrades.json"), "{broken");
    const started = await start({ isTTY: true });
    expect(started.exitCode, started.stderr).toBe(0);
    expect(started.stderr).toContain(exampleUpgrade.id);
    expect(started.stderr).toContain("config-upgrades.json");
  }, 30_000);
});
