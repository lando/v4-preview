import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { LANDOFILE_BASENAMES } from "@lando/landofile/traversal-policy";
import { resolveLandoRoots, sameRealpath } from "@lando/paths";
import { ROOT_ENV_VARIABLES, suppliedRootEnvVariables } from "@lando/paths/overlay";

const rootEnvKeys = [
  ...Object.values(ROOT_ENV_VARIABLES),
  // Setup appends its PATH block to this profile as the test user; never the real one.
  "LANDO_SHELL_PROFILE",
] as const;

let created: string | undefined;

type TestEnv = Readonly<Record<string, string | undefined>>;

const hasIsolatedGitConfig = (
  { GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME }: TestEnv,
  lexicalTemp: string,
  realTemp: string,
): boolean => {
  if (GIT_CONFIG_GLOBAL === undefined) return false;
  const root = dirname(GIT_CONFIG_GLOBAL);
  if (
    !/^(lando-test-roots-|lando-live-test-roots-)/.test(basename(root)) ||
    GIT_CONFIG_GLOBAL !== join(root, "gitconfig") ||
    XDG_CONFIG_HOME !== join(root, "xdg")
  )
    return false;
  // A fallback may itself be TMPDIR; live roots may use its canonical spelling.
  return [root, dirname(root)].some((path) => path === lexicalTemp || path === realTemp);
};

// Empty cwd fixtures need genuine root exhaustion, not a .lando.stop (which
// changes remediation). Author imports also require no ambient node_modules.
const inheritedFiles = [
  ...LANDOFILE_BASENAMES.flatMap((name) => [`${name}.yml`, `${name}.ts`]),
  ".lando.stop",
  "node_modules",
];

const inheritedFixtureInput = (base: string): string | undefined => {
  for (let dir = base; ; dir = dirname(dir)) {
    const name = inheritedFiles.find((file) => existsSync(join(dir, file)));
    if (name) return join(dir, name);
    if (dir === dirname(dir)) return undefined;
  }
};

const usableSystemTemp = (problem: string): string => {
  const candidates =
    process.platform === "win32"
      ? [process.env.LOCALAPPDATA, process.env.SystemRoot].flatMap((base) =>
          base ? [join(base, "Temp")] : [],
        )
      : ["/tmp", "/var/tmp"];
  for (const base of candidates) {
    try {
      const real = realpathSync(base);
      if (!inheritedFixtureInput(resolve(base)) && !inheritedFixtureInput(real))
        return mkdtempSync(join(real, "lando-test-roots-"));
    } catch {
      // Try the next system temp directory if this one is unusable.
    }
  }
  throw new Error(`${problem} No clean writable temporary directory found.`);
};

/**
 * Root slots that carry caller intent. `lando shellenv` exports the data root even at its
 * platform default, so a root at the location `@lando/paths` resolves with no root variable
 * set counts as unset rather than sending tests to the developer's real roots.
 */
export const intendedRootEnvVariables = (env: TestEnv): readonly string[] => {
  const defaults: Readonly<Record<string, string>> = {
    ...resolveLandoRoots({ env: { ...env }, sources: { user: false, env: false } }),
  };
  const intended = { ...env };
  for (const [slot, variable] of Object.entries(ROOT_ENV_VARIABLES)) {
    const value = env[variable];
    const fallback = defaults[slot];
    if (value && fallback !== undefined && sameRealpath(resolve(value), resolve(fallback)))
      delete intended[variable];
  }
  return suppliedRootEnvVariables(intended);
};

/** The temp directory a test child with this environment uses. */
export const testTempDirectory = (env: TestEnv): string =>
  (process.platform === "win32" ? env.TEMP || env.TMP : env.TMPDIR || env.TMP || env.TEMP) || tmpdir();

/**
 * Fills unset or default-located Lando roots and isolates Git config under one
 * `lando-test-roots-*` tree. Ownership is the returned path only; never remove a path read from env.
 */
const allocateIsolatedTestRoots = (env: Record<string, string | undefined>): string | undefined => {
  if (env.LANDO_TEST_USE_REAL_ROOTS === "1") return undefined;
  const supplied = intendedRootEnvVariables(env);
  const unsetKeys = rootEnvKeys.filter((key) =>
    key === "LANDO_SHELL_PROFILE" ? env[key] === undefined : !supplied.includes(key),
  );
  const lexical = resolve(testTempDirectory(env));
  let conflict = inheritedFixtureInput(lexical);
  let root: string | undefined;
  if (!conflict) {
    try {
      const real = realpathSync(lexical);
      conflict = inheritedFixtureInput(real);
      if (!conflict && statSync(real).isDirectory()) {
        if (unsetKeys.length === 0 && hasIsolatedGitConfig(env, lexical, real)) return undefined;
        root = mkdtempSync(join(lexical, "lando-test-roots-"));
      }
    } catch {
      // The configured path may be missing, dangling or unwritable.
    }
  }
  if (!root) {
    root = usableSystemTemp(
      conflict
        ? `Test fixtures would inherit ${conflict}.`
        : `Cannot use the configured temp directory ${lexical}.`,
    );
    env.TMPDIR = root;
    if (process.platform === "win32") {
      env.TEMP = root;
      env.TMP = root;
    }
  }
  const gitConfig = join(root, "gitconfig");
  // An explicit empty excludes path prevents shared setup from changing later Git classification.
  try {
    writeFileSync(gitConfig, "[core]\n\texcludesFile =\n");
  } catch (cause) {
    releaseIsolatedTestRoots(root);
    throw cause;
  }
  for (const key of unsetKeys) env[key] = join(root, key.toLowerCase());
  env.GIT_CONFIG_GLOBAL = gitConfig;
  env.XDG_CONFIG_HOME = join(root, "xdg");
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

/**
 * Hands `run` a copy of `env` whose unset roots point into one runner-owned tree, then removes
 * that tree once `run` settles, so `run` must settle only after its test child is reaped. A child
 * that inherits the isolated environment owns nothing. Live runs get no tree:
 * `runWithLiveTestRoots` allocates its Podman roots only while every key is unset.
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

/** The tree owned by this preload or by the runner that supplied its isolated environment. */
export const testFixtureRoot = (): string | undefined => {
  if (created !== undefined) return created;
  const env = process.env;
  const gitConfig = env.GIT_CONFIG_GLOBAL;
  if (gitConfig === undefined || env.LANDO_TEST_USE_REAL_ROOTS === "1") return undefined;
  const temp = resolve(testTempDirectory(env));
  const real = realpathSync(temp);
  return hasIsolatedGitConfig(env, temp, real) ? dirname(gitConfig) : undefined;
};
