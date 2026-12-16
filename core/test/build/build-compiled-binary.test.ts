import { describe, expect, test } from "bun:test";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
  CompiledBinaryBuildError,
  type CompiledBinaryBuildRunner,
  CompiledBinaryVersionError,
  buildCompiledBinary,
  createOpenTuiPruningPlugin,
  parseCompiledBinaryArgs,
  resolveOpenTuiNativeImport,
} from "../../../scripts/build-compiled-binary.ts";
import { opentuiNativeCatalog } from "../../../scripts/generated/opentui-native/catalog.generated.ts";
import { stubContainerHelperDir } from "./fixtures/container-helper-stubs.ts";

const CODEGEN_EXEC_ARGV = ["--disallow-code-generation-from-strings"];
const PROJECT_AUTOLOAD = {
  autoloadPackageJson: true,
  autoloadDotenv: false,
  autoloadBunfig: false,
  autoloadTsconfig: false,
};

const releaseTargets = Object.entries(opentuiNativeCatalog.targetToNativeRoot);
const fixtureShimAssets = async (): Promise<readonly [string, string]> => [
  "/fixture/lando-container-helper-linux-x64.tar.gz",
  "/fixture/lando-container-helper-linux-arm64.tar.gz",
];
const fixtureKitAssets = async (): Promise<readonly [string, string]> => [
  "/fixture/lando-plugin-authoring-kit.descriptor.gz",
  "/fixture/lando-plugin-authoring-kit.tar.gz",
];

describe("compiled binary OpenTUI native pruning", () => {
  test.each(releaseTargets)("keeps only the selected native root for %s", (target, selectedRoot) => {
    // Given: one of the six release targets and all eight catalog roots.
    // When: each exact native root is resolved for that target.
    const resolutions = opentuiNativeCatalog.allNativeRoots.map((root) => ({
      root,
      resolution: resolveOpenTuiNativeImport(target, root),
    }));

    // Then: the selected root resolves normally and the other seven use generated stubs.
    expect(resolutions.filter(({ resolution }) => resolution === undefined).map(({ root }) => root)).toEqual([
      selectedRoot,
    ]);
    expect(resolutions.filter(({ resolution }) => resolution !== undefined)).toEqual(
      opentuiNativeCatalog.allNativeRoots
        .filter((root) => root !== selectedRoot)
        .map((root) => ({ root, resolution: opentuiNativeCatalog.stubPathFor(target, root) })),
    );
  });

  test.each(releaseTargets)("leaves non-catalog imports untouched for %s", (target) => {
    // Given: imports near the OpenTUI native package namespace that are not exact catalog roots.
    const imports = [
      "@opentui/core",
      "@opentui/core/testing",
      "@opentui/core-linux-x64/index.js",
      "./@opentui/core-linux-x64",
      "@opentui/core-plan9-x64",
    ];

    // When: the imports are resolved for a release target.
    const resolutions = imports.map((path) => resolveOpenTuiNativeImport(target, path));

    // Then: every non-catalog import remains in Bun's normal resolver.
    expect(resolutions).toEqual(imports.map(() => undefined));
  });

  test("plugin registers the catalog exact-root filter", () => {
    // Given: the pruning plugin for one release target.
    const plugin = createOpenTuiPruningPlugin("linux-x64");

    // When: its public plugin metadata is inspected.
    const pluginName = plugin.name;

    // Then: it is the dedicated OpenTUI native pruning plugin.
    expect(pluginName).toBe("opentui-native-pruning");
  });

  test.each(releaseTargets)("build enables bytecode for %s", async (target, nativeRoot) => {
    // Given: a build runner that records the programmatic Bun build configuration.
    let received: Bun.BuildConfig | undefined;
    const runner: CompiledBinaryBuildRunner = async (config) => {
      received = config;
      return { success: true, logs: [], outputs: [] };
    };

    // When: a versioned binary is built for a release target.
    await buildCompiledBinary(
      { target, outfile: `./dist/lando-${target}`, version: "4.0.0-beta.1" },
      {
        build: runner,
        prepareHelperAssets: fixtureShimAssets,
        prepareAuthoringKit: fixtureKitAssets,
        host: "linux-x64",
      },
    );

    // Then: compile, code-generation hardening, bytecode, minification, sourcemap, define, and exactly one pruning plugin are preserved.
    expect(received).toMatchObject({
      target: "bun",
      format: "esm",
      compile: { target: `bun-${target}`, outfile: `./dist/lando-${target}` },
      bytecode: true,
      splitting: true,
      minify: true,
      sourcemap: "external",
      define: {
        __LANDO_CORE_VERSION__: '"4.0.0-beta.1"',
        __LANDO_OPENTUI_NATIVE_ROOT__: JSON.stringify(nativeRoot),
      },
    });
    expect<unknown>(received?.compile).toEqual({
      target: `bun-${target}`,
      outfile: `./dist/lando-${target}`,
      ...PROJECT_AUTOLOAD,
      execArgv: CODEGEN_EXEC_ARGV,
    });
    expect(received?.plugins).toHaveLength(1);
    expect(received?.plugins?.[0]?.name).toBe("opentui-native-pruning");
  });

  test("build rejects with Bun diagnostics when the build output is unsuccessful", async () => {
    // Given: Bun reports a failed build with a diagnostic instead of rejecting.
    const diagnostic: Bun.BuildOutput["logs"][number] = {
      name: "BuildMessage",
      position: null,
      message: "Could not resolve the compiled entrypoint.",
      level: "error",
    };
    const runner: CompiledBinaryBuildRunner = async () => ({
      success: false,
      logs: [diagnostic],
      outputs: [],
    });

    // When: the failed output is returned through the compiled-binary build boundary.
    const build = buildCompiledBinary(
      { target: "linux-x64", outfile: "./dist/lando-linux-x64" },
      { build: runner, prepareHelperAssets: fixtureShimAssets, prepareAuthoringKit: fixtureKitAssets },
    );

    // Then: callers receive a typed failure that preserves Bun's diagnostics.
    await expect(build).rejects.toBeInstanceOf(CompiledBinaryBuildError);
    await expect(build).rejects.toMatchObject({
      name: "CompiledBinaryBuildError",
      diagnostics: [diagnostic],
    });
  });

  test("Windows cross-compilation enables bytecode without changing production bundling", async () => {
    // Given: a Windows target and an explicitly non-Windows compiler host.
    const target = "windows-x64";
    let received: Bun.BuildConfig | undefined;
    // When: the central builder passes its configuration to Bun.
    await buildCompiledBinary(
      { target, outfile: "./dist/lando.exe", version: "4.0.0-dev.953" },
      {
        build: async (config) => {
          received = config;
          return { success: true, logs: [], outputs: [] };
        },
        prepareHelperAssets: fixtureShimAssets,
        prepareAuthoringKit: fixtureKitAssets,
        host: "linux-x64",
      },
    );
    // Then: bytecode, ESM splitting, and native pruning remain enabled on a different host.
    expect(received).toMatchObject({
      bytecode: true,
      format: "esm",
      splitting: true,
      minify: true,
      sourcemap: "external",
    });
    expect(received?.plugins).toHaveLength(1);
    expect(received?.compile).toEqual({
      target: `bun-${target}`,
      outfile: "./dist/lando.exe",
      ...PROJECT_AUTOLOAD,
      execArgv: CODEGEN_EXEC_ARGV,
    });
  });

  test("omits Windows resources for a non-Windows target on a Windows host", async () => {
    // Given: a Linux release target and a Windows compiler host.
    let received: Bun.BuildConfig | undefined;
    // When: the binary is cross-compiled from Windows.
    await buildCompiledBinary(
      { target: "linux-x64", outfile: "./dist/lando", version: "4.0.0-dev.1" },
      {
        build: async (config) => {
          received = config;
          return { success: true, logs: [], outputs: [] };
        },
        prepareHelperAssets: fixtureShimAssets,
        prepareAuthoringKit: fixtureKitAssets,
        host: "windows-x64",
      },
    );
    // Then: the compile configuration contains no Windows resources.
    expect(received?.compile).toEqual({
      target: "bun-linux-x64",
      outfile: "./dist/lando",
      ...PROJECT_AUTOLOAD,
      execArgv: CODEGEN_EXEC_ARGV,
    });
  });

  test("CLI accepts the normative Bun build flags and normalizes the target", () => {
    // Given: a Bun-prefixed target plus the required optimization flags and mixed value forms.
    const args = [
      "--target=bun-windows-x64",
      "--outfile",
      "./dist/lando-windows-x64.exe",
      "--version=4.0.0-beta.2",
      "--minify",
      "--sourcemap=external",
    ];

    // When: the wrapper parses its CLI arguments.
    const options = parseCompiledBinaryArgs(args);

    // Then: the target is normalized for platform selection and value inputs are preserved.
    expect(options).toEqual({
      target: "windows-x64",
      outfile: "./dist/lando-windows-x64.exe",
      version: "4.0.0-beta.2",
    });
  });

  test("build stamps a resolved 4.x version when none is supplied", async () => {
    // Given: a build runner that records the programmatic Bun build configuration.
    let received: Bun.BuildConfig | undefined;
    const runner: CompiledBinaryBuildRunner = async (config) => {
      received = config;
      return { success: true, logs: [], outputs: [] };
    };

    // When: a binary is built without an explicit --version.
    await buildCompiledBinary(
      { target: "linux-x64", outfile: "./dist/lando-linux-x64" },
      { build: runner, prepareHelperAssets: fixtureShimAssets, prepareAuthoringKit: fixtureKitAssets },
    );

    // Then: the compile-time token is always a real prerelease, never the working-tree pin.
    const stamped = received?.define?.__LANDO_CORE_VERSION__;
    expect(typeof stamped).toBe("string");
    const version = JSON.parse(String(stamped));
    expect(version).not.toBe("0.0.0");
    expect(version).toMatch(/^4\.\d+\.\d+/);
  });

  test("build refuses to stamp the 0.0.0 placeholder", async () => {
    const runner: CompiledBinaryBuildRunner = async () => ({ success: true, logs: [], outputs: [] });

    await expect(
      buildCompiledBinary(
        { target: "linux-x64", outfile: "./dist/lando-linux-x64", version: "0.0.0" },
        { build: runner, prepareHelperAssets: fixtureShimAssets, prepareAuthoringKit: fixtureKitAssets },
      ),
    ).rejects.toBeInstanceOf(CompiledBinaryVersionError);
  });

  test("build refuses stale generated decoders without running the build", async () => {
    // Given a generated decoder module built from different schemas.
    let buildCalls = 0;
    const runner: CompiledBinaryBuildRunner = async () => {
      buildCalls += 1;
      return { success: true, logs: [], outputs: [] };
    };

    // When the compiled-binary build starts.
    const build = buildCompiledBinary(
      { target: "linux-x64", outfile: "./dist/lando-linux-x64" },
      {
        build: runner,
        prepareHelperAssets: fixtureShimAssets,
        prepareAuthoringKit: fixtureKitAssets,
        compiledDecoderFingerprint: "different-schema-fingerprint",
      },
    );

    // Then it refuses with the codegen remediation and never invokes Bun.build.
    await expect(build).rejects.toThrow("Run `bun run codegen`, then retry.");
    expect(buildCalls).toBe(0);
  });

  test("CLI reports a placeholder version as a clean failure", async () => {
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        "run",
        "scripts/build-compiled-binary.ts",
        "--target",
        "linux-x64",
        "--outfile",
        "./dist/lando-linux-x64",
        "--version",
        "0.0.0",
      ],
      cwd: resolve(import.meta.dirname, "../../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Refusing to stamp compiled binary with placeholder version 0.0.0.");
    expect(stderr).not.toContain("Uncaught");
  });

  test("plain CLI compiles only the binary without distribution notice checks", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "lando-plain-compile-"));
    const helperDir = await stubContainerHelperDir();
    try {
      const calls = resolve(root, "calls.json");
      const proc = Bun.spawn({
        cmd: [
          process.execPath,
          "--preload",
          resolve(import.meta.dirname, "fixtures/compiled-binary-build-preload.ts"),
          "scripts/build-compiled-binary.ts",
          "--target=linux-x64",
          `--outfile=${resolve(root, "lando")}`,
          "--version=4.0.0-dev.1",
        ],
        cwd: resolve(import.meta.dirname, "../../.."),
        env: {
          ...process.env,
          LANDO_TEST_COMPILE_CALLS: calls,
          LANDO_COMPILE_METAFILE: "0",
          LANDO_CONTAINER_HELPER_DIR: helperDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);

      expect(exitCode, stderr).toBe(0);
      expect(await Bun.file(calls).json()).toEqual([{ compile: true, metafile: false }]);
      expect(await Bun.file(resolve(root, "THIRD_PARTY_NOTICES.md")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(helperDir, { recursive: true, force: true });
    }
  });

  test("CLI accepts --metafile-md and LANDO_COMPILE_METAFILE without changing default compile flags", () => {
    // Given / When
    const flagged = parseCompiledBinaryArgs(
      ["--target=linux-x64", "--outfile=./dist/lando", "--metafile-md", "./dist/lando.metafile.md"],
      {},
    );
    const fromEnv = parseCompiledBinaryArgs(["--target=linux-x64", "--outfile=./dist/lando"], {
      LANDO_COMPILE_METAFILE: "1",
    });
    const defaults = parseCompiledBinaryArgs(["--target=linux-x64", "--outfile=./dist/lando"], {});

    // Then: the debug flag is opt-in and does not appear on the default compile path.
    expect(flagged.metafileMd).toBe("./dist/lando.metafile.md");
    expect(fromEnv.metafileMd).toBe("./dist/lando.metafile.md");
    expect(defaults.metafileMd).toBeUndefined();
  });

  test("CLI accepts bun-windows-arm64 and normalizes the target", () => {
    const options = parseCompiledBinaryArgs([
      "--target=bun-windows-arm64",
      "--outfile",
      "./dist/lando-windows-arm64.exe",
    ]);

    expect(options).toEqual({
      target: "windows-arm64",
      outfile: "./dist/lando-windows-arm64.exe",
    });
  });
});

test("the build CLI refuses NODE_PRESERVE_SYMLINKS before bundling", async () => {
  // Given: a build environment that preserves symlinked workspace paths.
  const script = resolve(import.meta.dirname, "../../../scripts/build-compiled-binary.ts");
  const outdir = await mkdtemp(resolve(tmpdir(), "lando-build-guard-"));
  try {
    // When: the build CLI starts.
    const proc = Bun.spawn([process.execPath, script, "--outfile", resolve(outdir, "lando")], {
      env: { ...process.env, NODE_PRESERVE_SYMLINKS: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);

    // Then: it exits before writing a binary and names the setting.
    expect(exit).toBe(1);
    expect(stderr).toContain("NODE_PRESERVE_SYMLINKS");
    expect(await Bun.file(resolve(outdir, "lando")).exists()).toBe(false);
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});
