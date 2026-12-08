import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { providerImages } from "@lando/container-runtime/provider-images";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Schema } from "effect";
import { resolveCompiledBinaryVersion } from "../../../scripts/compiled-binary-version.ts";
import corePackage from "../../package.json";
import { compileCliTo } from "../_support/compiled-cli.ts";
import { withFifoChild } from "../cli/stdio-file-status-support.ts";
import { writeLinkedPluginFixture, writeRecipeTsFixture } from "./fixtures/compiled-author-modules.ts";
import { stubContainerHelperDir } from "./fixtures/container-helper-stubs.ts";

const coreRoot = resolve(import.meta.dirname, "../..");
const expectedBundledPluginNames: ReadonlyArray<string> = [
  "@lando/provider-lando",
  "@lando/provider-docker",
  "@lando/service-lando",
  "@lando/file-sync-mutagen",
  "@lando/proxy-traefik",
];

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface RunCommandOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const decodeEnvelope = (output: string): CommandResultEnvelope =>
  Schema.decodeUnknownSync(CommandResultEnvelope)(JSON.parse(output));

const runCommand = async (cmd: Array<string>, options: RunCommandOptions = {}): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd,
    cwd: options.cwd ?? coreRoot,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

describe("compiled binary build command", () => {
  test("uses bytecode for the canonical compiled entry", () => {
    expect(corePackage.scripts["build:compile"]).toContain(
      "bun run ../scripts/build-compiled-binary.ts --outfile ./dist/lando --minify --sourcemap=external",
    );
    expect(corePackage.scripts["build:compile"]).toContain("bun run ../scripts/sanitize-compiled-binary.ts");
  });
});

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("compiled Linux x64 binary", () => {
  test("builds an executable lando binary with version and help fast paths", async () => {
    const buildEnv = { ...process.env, LANDO_CONTAINER_HELPER_DIR: await stubContainerHelperDir() };
    const manifest = await runCommand([process.execPath, "run", "build:manifest"], { env: buildEnv });
    expect(manifest.exitCode).toBe(0);
    // Never `build:compile`: it writes core/dist/lando, the binary developer tooling runs.
    const relocatedRoot = await mkdtemp(resolve(tmpdir(), "lando-opentui-compiled-"));
    const buildDir = resolve(relocatedRoot, "build");
    const binaryPath = resolve(buildDir, "lando");
    await compileCliTo(binaryPath, buildEnv);

    const binary = await stat(binaryPath);
    expect(binary.isFile()).toBe(true);
    expect(binary.mode & 0o111).not.toBe(0);
    const binaryText = await Bun.file(binaryPath).text();
    expect(binaryText).not.toContain(".tsbuildinfo");
    expect(binaryText).toContain("built-in-command-registry");
    const embeddedOpenTuiAssets = new Set(
      binaryText.match(/\/\$bunfs\/root\/libopentui-[a-z0-9]+\.so/gu) ?? [],
    );
    expect([...embeddedOpenTuiAssets]).toHaveLength(1);
    expect(await Bun.file(resolve(buildDir, "libopentui.so")).exists()).toBe(false);
    expect(await Bun.file(resolve(buildDir, "node_modules")).exists()).toBe(false);
    for (const pluginName of expectedBundledPluginNames) {
      expect(binaryText).toContain(pluginName);
    }
    const dataHelper = providerImages.images.dataHelper;
    expect(binaryText).toContain(dataHelper.image);
    expect(binaryText).toContain(dataHelper.digest);

    const version = await runCommand([binaryPath, "--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toBe(resolveCompiledBinaryVersion({ cwd: resolve(coreRoot, "..") }));
    expect(version.stdout.trim()).not.toBe(corePackage.version);
    expect(version.stderr).toBe("");

    const help = await runCommand([binaryPath, "--help"]);
    expect(help.exitCode).toBe(0);
    // Native registry help must render the curated map. A silent exit-0
    // means the compiled entry never reached the dispatcher, which also guards
    // the canonical `bin/lando.ts` compile entry.
    expect(help.stdout).toContain("USAGE");
    expect(help.stdout).toContain("COMMON");
    expect(help.stdout).toContain("MORE");
    expect(help.stderr).not.toContain("could not find package.json");

    const relocatedBinary = resolve(relocatedRoot, "lando");
    const appRoot = resolve(relocatedRoot, "app");
    await copyFile(binaryPath, relocatedBinary);
    await mkdir(appRoot);
    const env = {
      ...process.env,
      LANDO_USER_CONF_ROOT: resolve(relocatedRoot, "config"),
      LANDO_USER_DATA_ROOT: resolve(relocatedRoot, "data"),
      LANDO_USER_CACHE_ROOT: resolve(relocatedRoot, "cache"),
      TERM: "xterm-256color",
    };
    Reflect.deleteProperty(env, "CI");
    const relocatedHelp = await runCommand([relocatedBinary, "--help"], {
      cwd: appRoot,
      env,
    });
    expect(relocatedHelp.exitCode).toBe(0);
    expect(relocatedHelp.stdout).toContain("USAGE");
    expect(relocatedHelp.stdout).toContain("COMMON");
    expect(relocatedHelp.stdout).toContain("MORE");
    expect(relocatedHelp.stderr).toBe("");
    const versionJson = await runCommand([relocatedBinary, "meta:version", "--format=json"], {
      cwd: appRoot,
      env,
    });
    const versionEnvelope = decodeEnvelope(versionJson.stdout);
    expect(versionJson.exitCode).toBe(0);
    expect(versionJson.stderr).toBe("");
    expect(versionEnvelope).toMatchObject({
      apiVersion: "v4",
      command: "meta:version",
      ok: true,
      result: { core: expect.any(String) },
    });

    // A shell sibling sharing the binary's stdout/stderr pipe must not inherit O_NONBLOCK (#1466).
    for (const argv of [["--version"], ["meta:version", "--format=json"]]) {
      await withFifoChild([relocatedBinary, ...argv], { cwd: appRoot, env }, async (child) => {
        expect(await child.exited).toBe(0);
      });
    }

    const tsAppRoot = resolve(relocatedRoot, "ts-app");
    await mkdir(tsAppRoot);
    await Bun.write(
      resolve(tsAppRoot, ".lando.yml"),
      "name: compiled-author\nservices:\n  web:\n    type: nginx\n",
    );
    await Bun.write(
      resolve(tsAppRoot, ".lando.local.ts"),
      `
      import { defineLandofile } from "@lando/sdk";
      import { Effect } from "effect";
      export default () => Effect.succeed(defineLandofile({ services: { web: { environment: { EXTRA: "host-modules" } } } }));
    `,
    );
    const authorConfig = await runCommand([relocatedBinary, "app:config", "--format=json"], {
      cwd: tsAppRoot,
      env,
    });
    expect(authorConfig.exitCode, authorConfig.stderr + authorConfig.stdout).toBe(0);
    expect(decodeEnvelope(authorConfig.stdout)).toMatchObject({
      ok: true,
      result: { landofile: { services: { web: { environment: { EXTRA: "host-modules" } } } } },
    });

    const codegenAppRoot = resolve(relocatedRoot, "codegen-app");
    await mkdir(codegenAppRoot);
    await Bun.write(
      resolve(codegenAppRoot, ".lando.yml"),
      "name: compiled-codegen\nservices:\n  web:\n    type: nginx\n",
    );
    await Bun.write(
      resolve(codegenAppRoot, ".lando.local.ts"),
      `
      import { defineLandofile } from "@lando/sdk";
      import { Effect } from "effect";
      const generated = new Function("return 'generated'")();
      export default () => Effect.succeed(defineLandofile({ services: { web: { environment: { EXTRA: generated } } } }));
    `,
    );
    const codegenConfig = await runCommand([relocatedBinary, "app:config", "--format=json"], {
      cwd: codegenAppRoot,
      env,
    });
    expect(codegenConfig.exitCode).toBe(1);
    expect(decodeEnvelope(codegenConfig.stdout)).toMatchObject({
      ok: false,
      error: {
        _tag: "LandofileParseError",
        message: expect.stringContaining("Code generation from strings disallowed"),
      },
    });

    const pluginRoot = resolve(relocatedRoot, "plugin");
    await writeLinkedPluginFixture(pluginRoot);
    const linked = await runCommand([relocatedBinary, "meta:plugin:link", pluginRoot, "--format=json"], {
      cwd: appRoot,
      env,
    });
    expect(linked.exitCode, linked.stderr + linked.stdout).toBe(0);
    const pluginCommand = await runCommand([relocatedBinary, "compiled:hello", "--format=json"], {
      cwd: appRoot,
      env,
    });
    expect(pluginCommand.exitCode, pluginCommand.stderr + pluginCommand.stdout).toBe(0);
    expect(decodeEnvelope(pluginCommand.stdout)).toMatchObject({
      ok: true,
      result: { message: "hello from disk" },
    });

    const recipeRoot = resolve(relocatedRoot, "compiled-recipe");
    await writeRecipeTsFixture(recipeRoot);
    const recipe = await runCommand([relocatedBinary, "meta:recipes:validate", recipeRoot, "--format=json"], {
      cwd: appRoot,
      env,
    });
    expect(recipe.exitCode, recipe.stderr + recipe.stdout).toBe(0);
    expect(decodeEnvelope(recipe.stdout)).toMatchObject({
      ok: true,
      result: { valid: true, id: "compiled-recipe" },
    });

    const jqOk = await runCommand([relocatedBinary, "version", "--jq", ".ok"], {
      cwd: appRoot,
      env,
    });
    expect(jqOk.exitCode).toBe(0);
    expect(jqOk.stdout.trim()).toBe("true");

    const jqRangeStarted = performance.now();
    const jqRange = await runCommand([relocatedBinary, "version", "--jq", "[range(100000000)]"], {
      cwd: appRoot,
      env,
    });
    expect(jqRange.exitCode).not.toBe(0);
    expect(performance.now() - jqRangeStarted).toBeLessThan(5000);

    const deferredJson = await runCommand([relocatedBinary, "meta:events:follow", "--format=json"], {
      cwd: appRoot,
      env,
    });
    const deferredEnvelope = decodeEnvelope(deferredJson.stdout);
    expect(deferredJson.exitCode).toBe(1);
    expect(deferredJson.stderr).toBe("");
    expect(deferredEnvelope).toMatchObject({
      apiVersion: "v4",
      command: "meta:events:follow",
      ok: false,
      error: { _tag: "NotImplementedError" },
    });

    const initialized = await runCommand(
      [relocatedBinary, "init", "--recipe", "drupal-cms", "--name", "compiled-init", "--yes"],
      { cwd: appRoot, env },
    );
    expect(initialized.exitCode, initialized.stderr + initialized.stdout).toBe(0);
    expect(initialized.stdout).toContain("Created compiled-init");
    expect(await Bun.file(resolve(appRoot, "compiled-init/.lando.yml")).exists()).toBe(true);

    let ptyOutput = "";
    const prompt = Bun.spawn({
      cmd: [relocatedBinary, "init"],
      cwd: appRoot,
      env,
      terminal: {
        cols: 100,
        rows: 30,
        data: (_terminal, data) => {
          ptyOutput += new TextDecoder().decode(data);
        },
      },
    });
    try {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        if (ptyOutput.includes("Pick a recipe")) break;
        await Bun.sleep(20);
      }
      expect(ptyOutput).toContain("Pick a recipe");
      expect(ptyOutput).toContain("╭");
    } finally {
      prompt.kill("SIGINT");
      expect(await prompt.exited).toBe(130);
      prompt.terminal?.close();

      const terminated = Bun.spawn({
        cmd: [relocatedBinary, "init"],
        cwd: appRoot,
        env,
        terminal: { cols: 100, rows: 30, data: () => undefined },
      });
      try {
        await Bun.sleep(100);
        terminated.kill("SIGTERM");
        expect(await terminated.exited).toBe(143);
      } finally {
        terminated.terminal?.close();
        await rm(relocatedRoot, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
