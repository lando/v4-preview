import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { lastEnvelope } from "../cli/subprocess-support.ts";
import { runCaptured } from "./fixtures/host-execution-process.ts";
import { removeAcceptanceRoot } from "./fixtures/opentui-acceptance-cleanup.ts";
import {
  buildSchema,
  copyAuthoredProject,
  installedVersion,
  objectField,
  pinnedSdkArchive,
  publishSchema,
  readAuthoredFiles,
  readJson,
  scaffoldSchema,
  testSchema,
  vendoredSdkVersion,
} from "./fixtures/plugin-authoring-project.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const windows = process.platform === "win32";

describe.skipIf(suppliedBinary === undefined)("compiled plugin authoring journey", () => {
  let root = "";
  let binary = "";
  let env: NodeJS.ProcessEnv = {};
  let app = "";
  let registryUrl = "";
  let registryRequests = 0;
  let registry: ReturnType<typeof Bun.serve> | undefined;
  let sdkVersion = "";
  let scaffoldedFiles: readonly string[] = [];
  let scaffoldedTestSource = "";
  const clones: Record<string, string> = {};

  const runCli = (args: readonly string[], cwd = app, timeoutMs = 120_000) =>
    runCaptured([binary, ...args], cwd, env, timeoutMs);

  const runJson = async (args: readonly string[], cwd = app) => {
    const result = await runCli([...args, "--format=json"], cwd);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    return lastEnvelope(result.stdout);
  };

  beforeAll(async () => {
    if (suppliedBinary === undefined || suppliedBinary === "")
      throw new Error("Supply a native binary with LANDO_TEST_COMPILED_CLI");
    root = await mkdtemp(join(tmpdir(), "lando-plugin-authoring-"));
    binary = join(root, windows ? "lando.exe" : "lando");
    await copyFile(resolve(suppliedBinary), binary);
    const emptyPath = join(root, "empty-path");
    await mkdir(emptyPath);
    await writeFile(join(root, "empty-npmrc"), "");
    registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        registryRequests += 1;
        return new Response("Not found", { status: 404 });
      },
    });
    registryUrl = registry.url.href;
    // Embedded Bun may materialize executable shims in the child's temp directory.
    const childTemp = join(root, "tmp");
    const localAppData = join(root, "local-app-data");
    const roamingAppData = join(root, "roaming-app-data");
    await Promise.all([childTemp, localAppData, roamingAppData].map((path) => mkdir(path)));
    const inheritedFixtureRoots =
      /^(LANDO_|BUN_|PWD$|PATH$|TEMP$|TMP$|TMPDIR$|HOME$|USERPROFILE$|LOCALAPPDATA$|APPDATA$|XDG_CONFIG_HOME$|XDG_DATA_HOME$|XDG_CACHE_HOME$|XDG_STATE_HOME$)/i;
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !inheritedFixtureRoots.test(key))),
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      TEMP: childTemp,
      TMP: childTemp,
      TMPDIR: childTemp,
      LOCALAPPDATA: localAppData,
      APPDATA: roamingAppData,
      XDG_CONFIG_HOME: join(root, "xdg-config"),
      XDG_DATA_HOME: join(root, "xdg-data"),
      XDG_CACHE_HOME: join(root, "xdg-cache"),
      XDG_STATE_HOME: join(root, "xdg-state"),
      PATH: windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : emptyPath,
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
      BUN_INSTALL_CACHE_DIR: join(root, "bun-cache"),
      BUN_CONFIG_REGISTRY: registryUrl,
      NPM_CONFIG_REGISTRY: registryUrl,
      NPM_CONFIG_USERCONFIG: join(root, "empty-npmrc"),
      HTTP_PROXY: registryUrl,
      HTTPS_PROXY: registryUrl,
      NO_PROXY: "127.0.0.1",
      TERM: "dumb",
      NO_COLOR: "1",
    };
    await mkdir(join(root, "home"), { recursive: true });
    const resolvedTemp = await runCli(
      ["bun", "-e", 'process.stdout.write(require("node:os").tmpdir())'],
      root,
    );
    expect(resolvedTemp.exitCode, resolvedTemp.stderr).toBe(0);
    expect(await realpath(resolvedTemp.stdout.trim())).toBe(await realpath(childTemp));

    app = join(root, "app");
    await mkdir(app);
    const scaffold = Schema.decodeUnknownSync(scaffoldSchema)(
      await runJson([
        "create",
        "plugin",
        ".",
        "--package",
        "@acme/lando-plugin-demo",
        "--variant",
        "bare",
        "--cspace",
        "acme",
        "--description",
        "Demo-plugin",
        "--no-interactive",
      ]),
    );
    expect(await realpath(scaffold.result.destination)).toBe(await realpath(app));
    scaffoldedFiles = scaffold.result.files.map(({ path }) => path);
    scaffoldedTestSource = await readFile(join(app, "test/plugin.test.ts"), "utf8");
    sdkVersion = (await installedVersion(app, "@lando/sdk")) ?? "";
    for (const name of ["test", "build", "publish", "fresh-publish"]) {
      const clone = join(root, `clone-${name}`);
      await copyAuthoredProject(app, clone, scaffoldedFiles);
      clones[name] = clone;
    }
  }, 240_000);

  afterAll(async () => {
    await registry?.stop(true);
    if (root !== "") await removeAcceptanceRoot(root);
  }, 60_000); // Several full dependency trees and transient Windows file locks can outlast the default.

  test("scaffolds source, tests, and a local authoring kit without an install step", async () => {
    // Given / When
    const packageJson = await readJson(join(app, "package.json"));
    const devDependencies = objectField(packageJson, "devDependencies");
    const dependencies = objectField(packageJson, "dependencies");
    const gitignore = await readFile(join(app, ".gitignore"), "utf8");
    // Then
    for (const file of ["src/index.ts", "src/service.ts", "test/plugin.test.ts", "tsconfig.json"])
      expect((await stat(join(app, file))).isFile(), file).toBe(true);
    expect(gitignore).toMatch(/^node_modules\/?$/mu);
    expect(gitignore).toMatch(/^dist\/?$/mu);
    const sdkDependency = devDependencies["@lando/sdk"];
    if (typeof sdkDependency !== "string") throw new Error("devDependencies['@lando/sdk'] is not a string");
    expect(sdkDependency.startsWith("file:")).toBe(true);
    const sdkReference = sdkDependency.slice("file:".length);
    expect(isAbsolute(sdkReference)).toBe(false);
    expect(dependencies["@lando/sdk"]).toBeUndefined();
    expect(dependencies.effect).toBeUndefined();
    const sdkArchivePath = resolve(app, sdkReference);
    expect(scaffoldedFiles).toContain(relative(app, sdkArchivePath).replaceAll("\\", "/"));
    expect(sdkVersion).toMatch(/^\d+\.\d+\.\d+/u);
    expect(await vendoredSdkVersion(sdkArchivePath)).toBe(sdkVersion);
    for (const [name, range] of Object.entries({ ...dependencies, ...devDependencies })) {
      if (typeof range !== "string" || /^(file|link|workspace):/u.test(range)) continue;
      const installed = await installedVersion(app, name);
      const version = range.startsWith("npm:") ? range.slice(range.lastIndexOf("@") + 1) : range;
      expect(installed, `${name} matches its exact authoring pin`).toBe(version);
    }
    // The optional TS6 compiler API needs its transitive compiler package, but a direct
    // pin would compete with TS7 for the project's tsc binary after a package-manager install.
    expect(devDependencies["@typescript/old"]).toBeUndefined();
    const compilerAlias = objectField(objectField(packageJson, "overrides"), "@typescript/typescript6")[
      "@typescript/old"
    ];
    expect(compilerAlias).toBe(`npm:typescript@${await installedVersion(app, "@typescript/old")}`);
    expect(registryRequests).toBe(0);
  }, 120_000);

  test("typechecks the generated source and tests with the local compiler", async () => {
    // Given / When
    const packageJson = await readJson(join(app, "package.json"));
    const compiler = await runCli(["bun", "run", "tsc", "--version"], app);
    const result = await runCli(["bun", "run", "typecheck"], app);
    // Then
    expect(compiler.exitCode, compiler.stderr + compiler.stdout).toBe(0);
    expect(compiler.stdout.trim()).toBe(`Version ${objectField(packageJson, "devDependencies").typescript}`);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
  }, 120_000);

  test("fails typecheck when the generated test tree violates the compiler", async () => {
    // Given
    await writeFile(
      join(app, "test/plugin.test.ts"),
      `${scaffoldedTestSource}\nconst broken: number = "not-a-number";\n`,
    );
    try {
      // When
      const result = await runCli(["bun", "run", "typecheck"], app);
      // Then
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr + result.stdout).toMatch(/test[\\/]plugin\.test\.ts[\s\S]*TS\d+/u);
    } finally {
      await writeFile(join(app, "test/plugin.test.ts"), scaffoldedTestSource);
    }
  }, 120_000);

  test("runs the generated tests through the compiled CLI", async () => {
    // Given / When
    const envelope = Schema.decodeUnknownSync(testSchema)(await runJson(["meta:plugin:test"]));
    // Then
    expect(envelope.result.exitCode).toBe(0);
    expect(envelope.result.pluginName).toBe("@acme/lando-plugin-demo");
  }, 120_000);

  test("builds declarations and keeps unrelated dependencies out of the local SDK link", async () => {
    // Given
    const packageJson = await readJson(join(app, "package.json"));
    await writeFile(
      join(app, "package.json"),
      `${JSON.stringify({ ...packageJson, dependencies: { ...objectField(packageJson, "dependencies"), "left-pad": "^1.3.0" } }, null, 2)}\n`,
    );
    // When
    const envelope = Schema.decodeUnknownSync(buildSchema)(await runJson(["meta:plugin:build"]));
    // Then
    expect(envelope.result.exitCode).toBe(0);
    expect(envelope.result.outputs).toEqual(expect.arrayContaining(["dist/index.js", "dist/index.d.ts"]));
    const dist = await readJson(join(app, "dist/package.json"));
    const distDependencies = objectField(dist, "dependencies");
    expect(objectField(objectField(dist, "exports"), ".")).toMatchObject({
      types: "./index.d.ts",
      import: "./index.js",
    });
    expect(distDependencies["left-pad"]).toBe("^1.3.0");
    expect(distDependencies.effect).toBeUndefined();
    expect(distDependencies["@lando/sdk"]).toBeUndefined();
    expect(JSON.stringify(dist)).not.toContain("file:");
  }, 120_000);

  test("rejects a fresh-dist publish when the pinned SDK archive differs from the running Lando", async () => {
    // Given
    await runJson(["meta:plugin:build"]);
    const archive = await pinnedSdkArchive(app);
    const original = await readFile(archive);
    const rest = scaffoldedFiles.filter((file) => resolve(app, file) !== archive);
    const authoredBefore = await readAuthoredFiles(app, rest);
    const distBefore = (await stat(join(app, "dist/package.json"))).mtimeMs;
    const before = registryRequests;
    const corrupt = Buffer.from("not the pinned SDK archive\n");
    await writeFile(archive, corrupt);
    try {
      // When
      const result = await runCli(["meta:plugin:publish", "--dry-run", "--no-test", "--format=json"], app);
      // Then
      expect(result.exitCode).not.toBe(0);
      const envelope = lastEnvelope(result.stdout);
      expect(envelope.ok).toBe(false);
      const digest = /lando-sdk-([a-f0-9]{64})\.tgz$/u.exec(archive)?.[1];
      expect(digest).toBeDefined();
      expect(envelope.error).toMatchObject({
        _tag: "PluginAuthoringError",
        packageName: "@lando/sdk",
        expected: digest,
        remediation: expect.stringMatching(/\S/u),
      });
      expect(await readAuthoredFiles(app, rest)).toEqual(authoredBefore);
      expect(await readFile(archive)).toEqual(corrupt);
      expect((await stat(join(app, "dist/package.json"))).mtimeMs).toBe(distBefore);
      expect(registryRequests).toBe(before);
    } finally {
      await writeFile(archive, original);
    }
  }, 120_000);

  test("dry-runs publish against the built artifact without a registry", async () => {
    // Given
    await runJson(["meta:plugin:build"]);
    const before = registryRequests;
    // When
    const envelope = Schema.decodeUnknownSync(publishSchema)(
      await runJson(["meta:plugin:publish", "--dry-run"]),
    );
    // Then
    expect(envelope.result.dryRun).toBe(true);
    expect(envelope.result.published).toBe(false);
    expect(envelope.result.exitCode).toBe(0);
    expect(envelope.result.packageContents).toEqual(
      expect.arrayContaining(["dist/index.js", "dist/index.d.ts"]),
    );
    expect(registryRequests).toBe(before);
    expect(registryRequests).toBe(0);
  }, 180_000);

  test("validates and reuses a current build without reinstalling the kit when tests are skipped", async () => {
    // Given
    const clone = clones["fresh-publish"] ?? "";
    await runJson(["meta:plugin:build"], clone);
    await rm(join(clone, "node_modules"), { recursive: true, force: true });
    const before = registryRequests;
    // When
    const envelope = Schema.decodeUnknownSync(publishSchema)(
      await runJson(["meta:plugin:publish", "--dry-run", "--no-test"], clone),
    );
    // Then
    expect(envelope.result).toMatchObject({ dryRun: true, published: false, rebuilt: false, tested: false });
    await expect(stat(join(clone, "node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(registryRequests).toBe(before);
  }, 180_000);

  test.each(["test", "build", "publish"] as const)(
    "rehydrates the authoring kit on a clone before the first meta %s",
    async (command) => {
      // Given
      const clone = clones[command] ?? "";
      expect(
        await stat(join(clone, "node_modules")).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      const before = registryRequests;
      // When
      const args = command === "publish" ? ["meta:plugin:publish", "--dry-run"] : [`meta:plugin:${command}`];
      const envelope = await runJson(args, clone);
      // Then
      expect(envelope.ok).toBe(true);
      expect(
        await stat(join(clone, "node_modules/@lando/sdk/package.json")).then((entry) => entry.isFile()),
      ).toBe(true);
      expect(await installedVersion(clone, "@lando/sdk")).toBe(sdkVersion);
      expect(registryRequests).toBe(before);
    },
    180_000,
  );
});
