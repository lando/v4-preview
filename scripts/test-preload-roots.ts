import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ROOT_ENV_VARIABLES, suppliedRootEnvVariables } from "@lando/paths/overlay";

const rootEnvKeys = [
  ...Object.values(ROOT_ENV_VARIABLES),
  // Setup appends its PATH block to this profile as the test user; never the real one.
  "LANDO_SHELL_PROFILE",
] as const;

let created: string | undefined;

type TestEnv = Readonly<Record<string, string | undefined>>;

const hasIsolatedGitConfig = ({ GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME }: TestEnv): boolean => {
  if (GIT_CONFIG_GLOBAL === undefined) return false;
  const root = dirname(GIT_CONFIG_GLOBAL);
  if (
    !/^(lando-test-roots-|lando-live-test-roots-)/.test(basename(root)) ||
    GIT_CONFIG_GLOBAL !== join(root, "gitconfig") ||
    XDG_CONFIG_HOME !== join(root, "xdg")
  )
    return false;
  const parent = dirname(root);
  const temp = resolve(tmpdir());
  // Live root retirement binds canonical paths even when TMPDIR is a symlink.
  return parent === temp || parent === realpathSync(temp);
};

/**
 * Fills unset Lando roots and isolates Git config under one `lando-test-roots-*`
 * tree. Ownership is the returned path only; never remove a path read from env.
 */
const allocateIsolatedTestRoots = (env: Record<string, string | undefined>): string | undefined => {
  if (env.LANDO_TEST_USE_REAL_ROOTS === "1") return undefined;
  const supplied = suppliedRootEnvVariables(env);
  const unsetKeys = rootEnvKeys.filter((key) =>
    key === "LANDO_SHELL_PROFILE" ? env[key] === undefined : !supplied.includes(key),
  );
  if (unsetKeys.length === 0 && hasIsolatedGitConfig(env)) return undefined;
  const root = mkdtempSync(join(resolve(tmpdir()), "lando-test-roots-"));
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
