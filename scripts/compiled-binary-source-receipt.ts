import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isContainerHelperBuildInput } from "@lando/container-runtime/container-helper/source";
import { sha256Hex } from "@lando/sdk/digest";

const workspaceSources = [":(glob)*/src/**", ":(glob)plugins/*/src/**"] as const;

// A compile metafile describes resolved imports, not newly added sources or inputs to
// the separately packed helper and authoring kit. Include their sources and assets too.
const authoredInputs = [
  ...workspaceSources,
  ":(glob)*/package.json",
  ":(glob)*/tsconfig.json",
  ":(glob)plugins/*/**",
  ":(exclude,glob)plugins/*/test/**",
  ":(exclude,glob)plugins/*/docs/**",
  ":(exclude,glob)plugins/*/*.md",
  ":(exclude)docs",
  ".bun-version",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "tsconfig.json",
  "core/bin",
  "core/build.config.ts",
  ":(glob)core/container-helper/*",
  "recipes",
  "templates",
  "starters",
  "vendor",
  "scripts/build-compiled-binary.ts",
  "scripts/compiled-binary-bundle.ts",
  "scripts/compiled-binary-version.ts",
  "scripts/ci-platforms.ts",
  "scripts/lando.ico",
  "scripts/windows-branding.ts",
] as const;

const generatedInputs = [
  ":(glob)*/src/**/generated/**",
  ":(glob)plugins/*/src/**/generated/**",
  "core/src/recipes/bundled.ts",
  ":(glob)sdk/dist/**/*.d.ts",
  "scripts/generated/opentui-native",
] as const;

class CompiledBinarySourceError extends Error {
  override readonly name = "CompiledBinarySourceError";
}

const gitInputPaths = async (root: string, args: readonly string[]): Promise<readonly string[]> => {
  await using child = Bun.spawn(["git", "ls-files", "-z", "--exclude-standard", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw new CompiledBinarySourceError(`Could not list build inputs: ${stderr.trim()}`);
  return stdout.split("\0").filter(Boolean);
};

const sourceFileDigest = async (root: string, path: string): Promise<string | undefined> => {
  try {
    return sha256Hex(await readFile(join(root, path)));
  } catch (cause) {
    // A tracked file deleted from the working tree is no longer an input.
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
};

export const compiledBinarySourceDigest = async (root: string): Promise<string> => {
  const [authored, generated] = await Promise.all([
    gitInputPaths(root, ["--cached", "--others", "--", ...authoredInputs]),
    gitInputPaths(root, ["--others", "--ignored", "--", ...generatedInputs]),
  ]);
  const paths = [...new Set([...authored, ...generated])]
    .filter(
      (path) => !path.startsWith("core/container-helper/") || isContainerHelperBuildInput(basename(path)),
    )
    .sort();
  const digest = createHash("sha256");
  for (let offset = 0; offset < paths.length; offset += 128) {
    const batch = paths.slice(offset, offset + 128);
    const contents = await Promise.all(batch.map((path) => sourceFileDigest(root, path)));
    for (const [index, path] of batch.entries()) {
      const content = contents[index];
      if (content !== undefined) digest.update(`${path}\0${content}\0`);
    }
  }
  return digest.digest("hex");
};

const sourceReceiptPath = (binary: string): string => `${binary}.source-digest`;

export const readCompiledBinarySourceReceipt = async (binary: string): Promise<string | undefined> => {
  try {
    return (await readFile(sourceReceiptPath(binary), "utf8")).trim();
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
};

export const buildWithCompiledBinarySourceReceipt = async (
  root: string,
  binary: string,
  build: () => Promise<unknown>,
): Promise<void> => {
  const digest = await compiledBinarySourceDigest(root);
  const receipt = sourceReceiptPath(binary);
  await rm(receipt, { force: true });
  await build();
  if (digest !== (await compiledBinarySourceDigest(root))) {
    throw new CompiledBinarySourceError(
      "Compiled CLI sources changed during the build. Rebuild with (cd core && bun run build).",
    );
  }
  const staging = `${receipt}.${process.pid}.tmp`;
  try {
    await writeFile(staging, `${digest}\n`);
    await rename(staging, receipt);
  } finally {
    await rm(staging, { force: true });
  }
};
