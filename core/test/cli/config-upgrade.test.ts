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

const json = async (argv: readonly string[]) => {
  const run = await cli([...argv, "--format=json"]);
  return { ...run, envelope: JSON.parse(run.stdout) };
};

const linkPlugin = async (name: string, configUpgrades: readonly unknown[]) => {
  const directory = join(root, name);
  const manifest = { name, version: "1.0.0", api: 4, entry: "./index.ts", contributes: { configUpgrades } };
  await mkdir(directory, { recursive: true });
  await Bun.write(
    join(directory, "package.json"),
    JSON.stringify({ name, version: "1.0.0", type: "module", main: "./index.ts", landoPlugin: manifest }),
  );
  // The listing must come from the manifest, so the module deliberately knows nothing about upgrades.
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

describe("lando app:config:upgrade", () => {
  test("lists, previews, and applies an upgrade from a linked plugin's manifest", async () => {
    expect(await linkPlugin("fixture-upgrades", [exampleUpgrade])).toMatchObject({ exitCode: 0 });
    const command = "lando app:config:upgrade fixture.example-env";
    const change = { op: "set", path: "services.web.environment.EXAMPLE", value: "1" };
    const listing = { id: exampleUpgrade.id, reason: exampleUpgrade.reason, command, status: "pending" };
    const source = await Bun.file(join(app, ".lando.yml")).text();

    expect((await json(["app:config:upgrade"])).envelope.result).toEqual({
      upgrades: [{ ...listing, changes: [change] }],
    });
    expect((await cli(["app:config:upgrade"])).stdout).toContain(
      'set services.web.environment.EXAMPLE to "1"',
    );

    const applied = {
      id: exampleUpgrade.id,
      changed: true,
      filePath: join(app, ".lando.yml"),
      changes: [change],
    };
    expect((await json(["app:config:upgrade", exampleUpgrade.id, "--dry-run"])).envelope.result).toEqual({
      ...applied,
      dryRun: true,
    });
    expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(source);

    const { stdout } = await cli(["app:config:upgrade", exampleUpgrade.id]);
    expect(stdout).toContain('set services.web.environment.EXAMPLE to "1"');
    expect(stdout).toContain("lando start");
    expect(stdout).not.toContain("rebuild");
    expect(await Bun.file(join(app, ".lando.yml")).text()).toBe(
      `${source}    environment:\n      EXAMPLE: "1"\n`,
    );
    expect((await json(["app:config:upgrade"])).envelope.result).toEqual({ upgrades: [] });
    expect((await json(["app:config:upgrade", exampleUpgrade.id])).envelope.result).toMatchObject({
      changed: false,
      changes: [],
    });
  });

  test("names the plugins that declare the same id, and doctor skips the section", async () => {
    await linkPlugin("fixture-one", [exampleUpgrade]);
    await linkPlugin("fixture-two", [exampleUpgrade]);
    const listed = await json(["app:config:upgrade"]);
    expect(listed.exitCode).toBe(1);
    expect(listed.envelope.error._tag).toBe("PluginDescriptorMismatchError");
    for (const name of ["fixture-one", "fixture-two", exampleUpgrade.id])
      expect(listed.envelope.error.message).toContain(name);

    const { result } = (await json(["doctor", "--app", "--section", "config-upgrades"])).envelope;
    expect(result.skipped).toEqual([
      expect.objectContaining({ section: "config-upgrades", reason: listed.envelope.error.message }),
    ]);
  });

  test("a misspelled entry key fails the link by path", async () => {
    const { appliesTo, ...entry } = exampleUpgrade;
    const linked = await linkPlugin("fixture-upgrades", [{ ...entry, appliesto: appliesTo }]);
    expect(linked.exitCode).toBe(1);
    expect(linked.stdout + linked.stderr).toContain("contributes.configUpgrades[0].appliesto");
  });

  test.each([
    [["--dismiss"]],
    [["--dry-run"]],
    [["--local"]],
    [[exampleUpgrade.id, "--dismiss", "--dry-run"]],
    [[exampleUpgrade.id, "--dismiss", "--local"]],
  ])("%j is a usage error", async (args) => {
    await linkPlugin("fixture-upgrades", [exampleUpgrade]);
    expect((await cli(["app:config:upgrade", ...args])).exitCode).toBe(2);
    expect(await Bun.file(join(root, "data", "config-upgrades.json")).exists()).toBe(false);
  });

  test("a dismissal that cannot be recorded fails the command", async () => {
    await linkPlugin("fixture-upgrades", [exampleUpgrade]);
    await Bun.write(join(root, "data", "config-upgrades.json"), "{broken");
    const dismissed = await json(["app:config:upgrade", exampleUpgrade.id, "--dismiss"]);
    expect(dismissed.exitCode).toBe(1);
    expect(dismissed.envelope.error._tag).toBe("StateStoreError");
  });
});

test("doctor warns about pending upgrades, passes dismissed ones, and passes when none are left", async () => {
  await linkPlugin("fixture-upgrades", [exampleUpgrade, conflictingUpgrade]);
  const section = async () => {
    const { result } = (await json(["doctor", "--app", "--section", "config-upgrades"])).envelope;
    return result.checks.filter((check: { section: string }) => check.section === "config-upgrades");
  };
  expect(await section()).toMatchObject([
    {
      subject: exampleUpgrade.id,
      status: "warn",
      context: {
        changes: ['set services.web.environment.EXAMPLE to "1"'],
        conflictsWith: [conflictingUpgrade.id],
      },
      solutions: [{ command: `lando app:config:upgrade ${exampleUpgrade.id}` }],
    },
    { subject: conflictingUpgrade.id, status: "warn" },
  ]);
  await cli(["app:config:upgrade", exampleUpgrade.id, "--dismiss"]);
  const [dismissed, pending] = await section();
  expect(dismissed).toMatchObject({ status: "pass", context: { status: "dismissed" } });
  expect(pending).toMatchObject({ status: "warn" });
  expect(pending.context).not.toHaveProperty("conflictsWith");
  await cli(["app:config:upgrade", conflictingUpgrade.id]);
  expect(await section()).toMatchObject([{ status: "pass", context: {} }]);

  await Bun.write(join(app, ".lando.yml"), "name: [broken\n");
  const { result } = (await json(["doctor", "--app", "--section", "config-upgrades"])).envelope;
  expect(result.skipped).toMatchObject([{ section: "config-upgrades" }]);
});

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
