#!/usr/bin/env bun
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

import { CONTAINER_HELPER_ARCHES } from "@lando/container-runtime/container-helper";
import { resolveContainerHelper } from "@lando/container-runtime/container-helper/assets";
import { containerHelperNotices } from "@lando/container-runtime/container-helper/notices";
import {
  CONTAINER_HELPER_SOURCE_DIGEST_PATH,
  CONTAINER_HELPER_SOURCE_ROOT,
  containerHelperSourceDigest,
} from "@lando/container-runtime/container-helper/source";
import { Effect } from "effect";

import { preservedSymlinksMessage } from "../core/bin/preserve-symlinks.ts";
import { fingerprintCompiledDecoderAsts } from "../core/src/cli/compiled-decoder-fingerprint.ts";
import { COMPILED_DECODER_ASTS } from "../core/src/cli/compiled-decoder-targets.ts";
import * as generatedCompiledDecoders from "../core/src/cli/generated/compiled-decoders.mjs";
import { packAuthoringKit } from "../core/src/plugins/authoring-kit/pack.ts";
import { loadWorkspaceAuthoringKit } from "../core/src/plugins/authoring-kit/plan-source.ts";
import { CI_PLATFORMS, type CiPlatform, isWindowsCiPlatform } from "./ci-platforms.ts";
import { compiledBinaryBundleConfig } from "./compiled-binary-bundle.ts";
import { buildWithCompiledBinarySourceReceipt } from "./compiled-binary-source-receipt.ts";
import { CompiledBinaryVersionError, resolveCompiledBinaryVersion } from "./compiled-binary-version.ts";
import { WINDOWS_BRANDING, windowsPeVersion } from "./windows-branding.ts";

export { createOpenTuiPruningPlugin, resolveOpenTuiNativeImport } from "./compiled-binary-bundle.ts";
export { CompiledBinaryVersionError } from "./compiled-binary-version.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_OUTFILE = resolve(REPO_ROOT, "core/dist/lando");

export interface CompiledBinaryOptions {
  readonly target?: string;
  readonly outfile: string;
  readonly version?: string;
  readonly metafileMd?: string;
}

export type CompiledBinaryBuildRunner = (config: Bun.BuildConfig) => Promise<Bun.BuildOutput>;
export type ContainerHelperAssetBuilder = (stagingDir: string) => Promise<readonly string[]>;
export type PluginAuthoringKitAssetBuilder = (
  stagingDir: string,
  target: string,
) => Promise<readonly string[]>;

/**
 * Replaceable build inputs. Tests stub the asset preparation steps so a
 * configuration assertion never packs the real helper or authoring kit.
 */
export interface CompiledBinaryDependencies {
  readonly build?: CompiledBinaryBuildRunner;
  readonly prepareHelperAssets?: ContainerHelperAssetBuilder;
  readonly prepareAuthoringKit?: PluginAuthoringKitAssetBuilder;
  /** Release target id of the machine running the build. */
  readonly host?: string;
  /** Fingerprint recorded in the generated decoder module; tests inject a stale value. */
  readonly compiledDecoderFingerprint?: string;
}

class CompiledDecoderStaleError extends Error {
  override readonly name = "CompiledDecoderStaleError";
}

const assertCompiledDecodersCurrent = (recorded: string | undefined): void => {
  if (recorded === fingerprintCompiledDecoderAsts(COMPILED_DECODER_ASTS)) return;
  throw new CompiledDecoderStaleError(
    "Generated schema decoders in core/src/cli/generated/ were built from different schemas than this checkout. Run `bun run codegen`, then retry.",
  );
};

/**
 * A helper directory written by `build:container-helper` records the source digest it was built
 * from; refuse to embed one built from other sources. Test stubs record no digest and pass.
 */
const assertHelperOverrideCurrent = async (dir: string): Promise<void> => {
  const recorded = Bun.file(resolve(dir, basename(CONTAINER_HELPER_SOURCE_DIGEST_PATH)));
  if (!(await recorded.exists())) return;
  if ((await recorded.text()).trim() === (await containerHelperSourceDigest())) return;
  throw new Error(
    `The container helper in LANDO_CONTAINER_HELPER_DIR (${dir}) was built from different sources than core/container-helper. Run \`bun run --filter='@lando/core' build:container-helper\` and point LANDO_CONTAINER_HELPER_DIR at core/container-helper/dist, or unset it.`,
  );
};

/**
 * Gzips the prebuilt static helper for every Linux arch into embeddable assets
 * named by digest. The helpers come from `LANDO_CONTAINER_HELPER_DIR` or from
 * `bun run build:container-helper`, which builds them with Lando.
 */
export const buildContainerHelperAssets: ContainerHelperAssetBuilder = async (stagingDir) => {
  const override = process.env.LANDO_CONTAINER_HELPER_DIR;
  if (override !== undefined) await assertHelperOverrideCurrent(override);
  await containerHelperNotices(override ?? resolve(CONTAINER_HELPER_SOURCE_ROOT, "dist"));
  const assets: string[] = [];
  for (const arch of CONTAINER_HELPER_ARCHES) {
    const helper = await Effect.runPromise(
      resolveContainerHelper({ os: "linux", arch }, { standalone: false }),
    );
    const asset = resolve(stagingDir, `lando-container-helper-linux-${arch}-${helper.digest}.gz`);
    await writeFile(asset, gzipSync(await readFile(helper.path), { level: 9 }));
    assets.push(asset);
  }
  return assets;
};

/**
 * Packs the authoring dependency tree the compiled binary carries, so a scaffolded plugin
 * project is editor-ready offline. `@typescript/native` installs as `typescript`, and the
 * payload includes the target's native compiler package.
 */
export const buildPluginAuthoringKitAssets: PluginAuthoringKitAssetBuilder = async (stagingDir, target) => {
  const plan = await loadWorkspaceAuthoringKit({ target });
  const packed = await packAuthoringKit(plan);
  const descriptorPath = resolve(stagingDir, packed.descriptorName);
  const archivePath = resolve(stagingDir, packed.archiveName);
  await writeFile(descriptorPath, packed.descriptor);
  await writeFile(archivePath, packed.archive);
  return [descriptorPath, archivePath];
};

export class CompiledBinaryBuildError extends Error {
  override readonly name = "CompiledBinaryBuildError";

  constructor(readonly diagnostics: ReadonlyArray<Bun.BuildOutput["logs"][number]>) {
    const details = diagnostics.map((diagnostic) => diagnostic.message).join("\n");
    super(`Compiled binary build failed.${details === "" ? "" : `\n${details}`}`);
  }
}

const platformFor = (target: string): CiPlatform => {
  const platform = CI_PLATFORMS.find(
    (candidate) => candidate.id === target || candidate.bunTarget === target,
  );
  if (platform === undefined) throw new Error(`Unknown Lando release target: ${target}.`);
  return platform;
};

const bunTargetFor = (platform: CiPlatform): Bun.Build.CompileTarget => {
  switch (platform.bunTarget) {
    case "bun-darwin-arm64":
    case "bun-darwin-x64":
    case "bun-linux-arm64":
    case "bun-linux-x64":
    case "bun-windows-x64":
    case "bun-windows-arm64":
      return platform.bunTarget;
    default:
      throw new Error(`Unsupported Bun compile target: ${platform.bunTarget}.`);
  }
};

const hostTarget = (): string =>
  `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;

const emitMetafileMarkdown = async (options: CompiledBinaryOptions): Promise<void> => {
  if (options.metafileMd === undefined) return;

  const metafileMd = resolve(options.metafileMd);
  const stagingDir = await mkdtemp(resolve(tmpdir(), "lando-compile-metafile-"));
  try {
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        "build",
        resolve(REPO_ROOT, "core/bin/lando.ts"),
        "--target=bun",
        "--format=esm",
        `--outfile=${resolve(stagingDir, "lando.js")}`,
        `--metafile-md=${metafileMd}`,
      ],
      cwd: REPO_ROOT,
      stdout: "inherit",
      stderr: "inherit",
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      throw new Error(`bun build --metafile-md failed with exit code ${exitCode}.`);
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
};

export const buildCompiledBinary = async (
  options: CompiledBinaryOptions,
  dependencies: CompiledBinaryDependencies = {},
): Promise<Bun.BuildOutput> => {
  const build = dependencies.build ?? ((config) => Bun.build(config));
  const prepareHelperAssets = dependencies.prepareHelperAssets ?? buildContainerHelperAssets;
  const prepareAuthoringKit = dependencies.prepareAuthoringKit ?? buildPluginAuthoringKitAssets;
  const host = dependencies.host ?? hostTarget();
  assertCompiledDecodersCurrent(
    dependencies.compiledDecoderFingerprint ?? generatedCompiledDecoders.fingerprint,
  );
  const platform = platformFor(options.target ?? hostTarget());
  const version = resolveCompiledBinaryVersion({
    ...(options.version === undefined ? {} : { explicit: options.version }),
    cwd: REPO_ROOT,
  });
  const stagingDir = await mkdtemp(resolve(tmpdir(), "lando-compile-shims-"));
  try {
    if (isWindowsCiPlatform(platform) && !isWindowsCiPlatform({ id: host })) {
      console.warn(
        `[build-compiled-binary] ${platform.id}: Bun cannot embed the Lando icon or version info when cross-compiling; this binary keeps Bun's defaults. Compile on Windows for a branded binary.`,
      );
    }
    const helperAssets = await prepareHelperAssets(stagingDir);
    const authoringKitAssets = await prepareAuthoringKit(stagingDir, platform.id);
    const output = await build({
      ...compiledBinaryBundleConfig(platform.id, version, [
        resolve(REPO_ROOT, "core/bin/lando.ts"),
        ...helperAssets,
        ...authoringKitAssets,
      ]),
      compile: {
        target: bunTargetFor(platform),
        outfile: options.outfile,
        // External author imports need package manifests, read on demand at import time.
        // With dotenv autoload on, Bun 1.4 also reads the cwd's package.json at startup and
        // prints parse errors for a malformed one, so these flags must change together;
        // compiled-project-isolation.integration.test.ts fails if that coupling returns.
        autoloadPackageJson: true,
        autoloadDotenv: false,
        autoloadBunfig: false,
        autoloadTsconfig: false,
        // Baked into the executable: eval() and the Function constructors throw. Not `=strict`:
        // from Bun 1.4.4 that level also refuses every JS/TS file a compiled executable imports
        // from disk, which is how .lando.ts, recipe.ts, and installed plugins load. BUN_BE_BUN=1
        // re-entry runs Bun without this flag, so the host-shell --eval path keeps working.
        execArgv: ["--disallow-code-generation-from-strings"],
        // Bun applies PE branding only on Windows hosts; CI uses native Windows runners.
        ...(isWindowsCiPlatform(platform) && isWindowsCiPlatform({ id: host })
          ? { windows: { ...WINDOWS_BRANDING, version: windowsPeVersion(version) } }
          : {}),
      },
      bytecode: true,
    });
    if (!output.success) throw new CompiledBinaryBuildError(output.logs);
    await emitMetafileMarkdown(options);
    return output;
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
};

/**
 * Stage beside the final binary so the rename stays on one filesystem.
 * Bun embeds maps for stack traces. Discard the temporary external maps
 * instead of accumulating chunk files in the default output directory.
 */
export const stageDefaultCompiledBinary = async (
  binary: string,
  build: (stagedBinary: string) => Promise<unknown>,
): Promise<void> => {
  const outdir = dirname(binary);
  const name = basename(binary);
  await mkdir(outdir, { recursive: true });
  const staging = await mkdtemp(resolve(outdir, `.${name}.build-`));
  try {
    const candidate = resolve(staging, name);
    await build(candidate);
    // Invalidate the previous stamp only after compilation, before replacing the executable.
    const stamp = `${binary}.source-digest`;
    await rm(stamp, { force: true });
    await rename(candidate, binary);
    // Receipts are best effort. Live tests verify both digests before trusting one.
    const stagedStamp = `${candidate}.source-digest`;
    if (await Bun.file(stagedStamp).exists()) {
      await rename(stagedStamp, stamp).catch(() => console.warn(`Warning: could not install ${stamp}`));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

export const parseCompiledBinaryArgs = (
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CompiledBinaryOptions => {
  let target: string | undefined;
  let outfile = DEFAULT_OUTFILE;
  let version: string | undefined;
  let metafileMd: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      throw new Error("Unexpected empty compiled binary argument.");
    }
    if (arg === "--") continue;
    if (arg === "--minify") continue;

    const equalsIndex = arg.indexOf("=");
    const flag = equalsIndex === -1 ? arg : arg.slice(0, equalsIndex);
    const inlineValue = equalsIndex === -1 ? undefined : arg.slice(equalsIndex + 1);
    if (
      flag !== "--target" &&
      flag !== "--outfile" &&
      flag !== "--version" &&
      flag !== "--sourcemap" &&
      flag !== "--metafile-md"
    ) {
      throw new Error(`Unknown compiled binary argument: ${arg}`);
    }
    const value = inlineValue ?? args[index + 1];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`${flag} expects a value.`);
    }
    if (inlineValue === undefined) index += 1;

    if (flag === "--sourcemap") {
      if (value !== "external") throw new Error("--sourcemap must be external.");
      continue;
    }

    if (flag === "--target") target = platformFor(value).id;
    if (flag === "--outfile") outfile = value;
    if (flag === "--version") version = value;
    if (flag === "--metafile-md") metafileMd = value;
  }

  if (metafileMd === undefined && env.LANDO_COMPILE_METAFILE === "1") {
    metafileMd = `${outfile}.metafile.md`;
  }

  return {
    ...(target === undefined ? {} : { target }),
    outfile,
    ...(version === undefined ? {} : { version }),
    ...(metafileMd === undefined ? {} : { metafileMd }),
  };
};

if (import.meta.main) {
  // Package scripts run this from core/, where the repo-root bunfig preload does not apply.
  const preservedSymlinks = preservedSymlinksMessage(process.env, process.execArgv);
  if (preservedSymlinks !== undefined) {
    console.error(preservedSymlinks);
    process.exit(1);
  }
  try {
    const options = parseCompiledBinaryArgs(Bun.argv.slice(2));
    const windows = isWindowsCiPlatform(platformFor(options.target ?? hostTarget()));
    const extension = windows ? ".exe" : "";
    const binary = resolve(
      windows && !options.outfile.endsWith(extension) ? `${options.outfile}${extension}` : options.outfile,
    );
    // Keep custom builds and their external debug maps at the requested path.
    if (binary === `${DEFAULT_OUTFILE}${extension}`) {
      await stageDefaultCompiledBinary(binary, (stagedBinary) =>
        buildWithCompiledBinarySourceReceipt(REPO_ROOT, stagedBinary, () =>
          buildCompiledBinary({ ...options, outfile: stagedBinary }),
        ),
      );
    } else await buildCompiledBinary(options);
  } catch (error) {
    if (
      !(
        error instanceof CompiledBinaryBuildError ||
        error instanceof CompiledBinaryVersionError ||
        error instanceof CompiledDecoderStaleError
      )
    ) {
      throw error;
    }
    console.error(error.message);
    process.exitCode = 1;
  }
}
