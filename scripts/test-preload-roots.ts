import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LANDOFILE_BASENAMES } from "@lando/landofile/traversal-policy";
import { ROOT_ENV_VARIABLES, suppliedRootEnvVariables } from "@lando/paths/overlay";

const rootEnvKeys = [
  ...Object.values(ROOT_ENV_VARIABLES),
  // Setup appends its PATH block to this profile as the test user; never the real one.
  "LANDO_SHELL_PROFILE",
] as const;

let created: string | undefined;

// Empty cwd fixtures need genuine root exhaustion, not a .lando.stop (which
// changes remediation). Author imports also require no ambient node_modules.
const inheritedFiles = [
  ...LANDOFILE_BASENAMES.flatMap((name) => [`${name}.yml`, `${name}.ts`]),
  ".lando.stop",
  "node_modules",
];

const inheritedFixtureInput = (base: string): string | undefined => {
  // Discovery may start from the supplied path or from getcwd after chdir.
  for (const start of new Set([resolve(base), realpathSync(base)])) {
    for (let dir = start; ; dir = dirname(dir)) {
      const name = inheritedFiles.find((file) => existsSync(join(dir, file)));
      if (name) return join(dir, name);
      if (dir === dirname(dir)) break;
    }
  }
  return undefined;
};

const outsideProject = (conflict: string): string => {
  const candidates =
    process.platform === "win32"
      ? [process.env.LOCALAPPDATA, process.env.SystemRoot].flatMap((base) =>
          base ? [join(base, "Temp")] : [],
        )
      : ["/tmp", "/var/tmp"];
  for (const base of candidates) {
    try {
      if (!inheritedFixtureInput(base)) return mkdtempSync(join(realpathSync(base), "lando-test-roots-"));
    } catch {
      // A system temp directory may be absent or unwritable.
    }
  }
  throw new Error(`Test fixtures would inherit ${conflict}. No clean writable temporary directory found.`);
};

/**
 * Fills each unset Lando root under one `lando-test-roots-*` tree. Ownership is
 * the returned path only; never remove a path read from env. Mutates `env`.
 */
const allocateIsolatedTestRoots = (env: Record<string, string | undefined>): string | undefined => {
  if (env.LANDO_TEST_USE_REAL_ROOTS === "1") return undefined;
  const supplied = suppliedRootEnvVariables(env);
  const unsetKeys = rootEnvKeys.filter((key) =>
    key === "LANDO_SHELL_PROFILE" ? env[key] === undefined : !supplied.includes(key),
  );
  const base =
    process.platform === "win32"
      ? env.TEMP || env.TMP || tmpdir()
      : env.TMPDIR || env.TMP || env.TEMP || tmpdir();
  const conflict = inheritedFixtureInput(base);
  if (!conflict && unsetKeys.length === 0) return undefined;
  const root = conflict ? outsideProject(conflict) : mkdtempSync(join(base, "lando-test-roots-"));
  if (conflict) {
    // The child and its CLI subprocesses share only the disposable tree.
    env.TMPDIR = root;
    if (process.platform === "win32") {
      env.TEMP = root;
      env.TMP = root;
    }
  }
  for (const key of unsetKeys) env[key] = join(root, key.toLowerCase());
  return root;
};

const releaseIsolatedTestRoots = (directory: string | undefined): void => {
  if (directory === undefined) return;
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (cause) {
    const code =
      cause instanceof Error && "code" in cause && cause.code !== undefined ? String(cause.code) : "unknown";
    process.stderr.write(`failed to remove test roots ${directory} (${code})\n`);
  }
};

type TestEnv = Readonly<Record<string, string | undefined>>;

/**
 * Hands `run` a copy of `env` whose unset roots point into one runner-owned tree, then removes
 * that tree once `run` settles, so `run` must settle only after its test child is reaped. A child
 * that inherits all four keys owns nothing. Live runs get no tree: `runWithLiveTestRoots`
 * allocates its Podman roots only while every key is unset.
 */
export const withRunnerOwnedTestRoots = async <A>(
  options: { readonly env: TestEnv; readonly live: boolean },
  run: (env: TestEnv) => Promise<A>,
): Promise<A> => {
  const env = { ...options.env };
  const directory = options.live ? undefined : allocateIsolatedTestRoots(env);
  try {
    return await run(env);
  } finally {
    releaseIsolatedTestRoots(directory);
  }
};

/** Process preload: allocate, remove on `exit` (covers `bun -e` / script import). */
export const installProcessTestRoots = (): void => {
  created = allocateIsolatedTestRoots(process.env);
  if (created !== undefined) process.on("exit", releaseCreatedTestRoots);
};

export const releaseCreatedTestRoots = (): void => {
  releaseIsolatedTestRoots(created);
  created = undefined;
};
