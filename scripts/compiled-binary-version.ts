/**
 * Resolve the version stamped into compiled `lando` binaries.
 *
 * The stamp comes from an explicit value, the environment, or git, never the
 * working-tree `package.json` version: `--version` and `lando doctor` share it.
 *
 * Tags are optional. Existing CI checkouts already use `fetch-depth: 0`; if tags
 * were not fetched, this resolver still derives a real 4.x prerelease from the
 * commit SHA instead of requiring `fetch-tags: true`.
 */
import { isPlaceholderCoreVersion, normalizeDescribedVersion } from "@lando/engine/version";

export class CompiledBinaryVersionError extends Error {
  override readonly name = "CompiledBinaryVersionError";
}

const GIT_DESCRIBE_ARGS = ["describe", "--tags", "--always", "--dirty", "--match", "v[0-9]*"] as const;

export interface ResolveCompiledBinaryVersionInput {
  readonly explicit?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly describe?: () => string | undefined;
  readonly revParse?: () => string | undefined;
  readonly cwd?: string;
}

const trimVersion = (value: string): string => value.trim().replace(/\r/g, "");

const normalizeOrThrow = (raw: string): string => {
  const normalized = normalizeDescribedVersion(raw);
  if (normalized === undefined) {
    throw new CompiledBinaryVersionError("Compiled binary version must not be empty.");
  }
  return normalized;
};

const readEnvVersion = (env: NodeJS.ProcessEnv): string | undefined => {
  for (const key of ["LANDO_RELEASE_VERSION", "LANDO_CORE_VERSION"] as const) {
    const value = env[key];
    if (value !== undefined && trimVersion(value) !== "") return value;
  }
  return undefined;
};

const decodeStdout = (stdout: Uint8Array): string | undefined => {
  const trimmed = trimVersion(new TextDecoder().decode(stdout));
  return trimmed === "" ? undefined : trimmed;
};

const spawnGitDescribe = (cwd: string): string | undefined => {
  const proc = Bun.spawnSync({
    cmd: ["git", ...GIT_DESCRIBE_ARGS],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return undefined;
  return decodeStdout(proc.stdout);
};

const spawnGitRevParse = (cwd: string): string | undefined => {
  const proc = Bun.spawnSync({
    cmd: ["git", "rev-parse", "--short=12", "HEAD"],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return undefined;
  return decodeStdout(proc.stdout);
};

const acceptResolved = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const normalized = normalizeOrThrow(raw);
  return isPlaceholderCoreVersion(normalized) ? undefined : normalized;
};

export const resolveCompiledBinaryVersion = (input: ResolveCompiledBinaryVersionInput = {}): string => {
  const env = input.env ?? process.env;
  const candidates = [input.explicit, readEnvVersion(env)];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const normalized = normalizeOrThrow(candidate);
    if (isPlaceholderCoreVersion(normalized)) {
      throw new CompiledBinaryVersionError(
        `Refusing to stamp compiled binary with placeholder version ${normalized}.`,
      );
    }
    return normalized;
  }

  const cwd = input.cwd ?? process.cwd();
  // Provided hooks win even when they return undefined, so tests can simulate
  // a checkout with no tags and CI without fetch-tags without hitting the
  // real worktree.
  const describedRaw = input.describe !== undefined ? input.describe() : spawnGitDescribe(cwd);
  const described = acceptResolved(describedRaw);
  if (described !== undefined) return described;

  // No matching tag (shallow CI checkout without fetch-tags, or describe failed).
  // Stamp a real 4.x prerelease from the commit SHA instead of the workspace placeholder.
  const shaRaw = input.revParse !== undefined ? input.revParse() : spawnGitRevParse(cwd);
  const sha = acceptResolved(shaRaw);
  if (sha !== undefined) return sha;

  throw new CompiledBinaryVersionError(
    "Unable to resolve a non-placeholder 4.x version for the compiled binary. Pass --version, set LANDO_CORE_VERSION, or run from a git checkout.",
  );
};

export const assertCompiledBinaryVersion = (version: string): string => {
  const trimmed = trimVersion(version);
  if (trimmed === "" || isPlaceholderCoreVersion(trimmed)) {
    throw new CompiledBinaryVersionError(
      `compiled binary reported placeholder version: ${trimmed === "" ? "(empty)" : trimmed}`,
    );
  }
  return trimmed;
};
