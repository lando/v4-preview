import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { tempPodmanRootEnv } from "@lando/engine/testing/temp-root-retirement";
import { resolveLandoRoots } from "@lando/paths";
import { withRunnerOwnedTestRoots } from "../../../scripts/test-preload-roots.ts";

const rootEnvKeys = [
  "LANDO_USER_DATA_ROOT",
  "LANDO_USER_CACHE_ROOT",
  "LANDO_USER_CONF_ROOT",
  "LANDO_SYSTEM_PLUGIN_ROOT",
] as const;
const repoRoot = resolve(import.meta.dirname, "../../..");
const preload = join(repoRoot, "scripts/test-preload.ts");
const dumpRoots = `console.log(${JSON.stringify(rootEnvKeys)}.map(key => process.env[key] ?? "<unset>").join("\\n"));`;
const tempRoots = new Set<string>();

const runPreloadScript = (script: string, overrides: NodeJS.ProcessEnv) => {
  const env = { ...process.env };
  for (const key of [...rootEnvKeys, "LANDO_SHELL_PROFILE", "LANDO_TEST_USE_REAL_ROOTS"]) delete env[key];
  const child = Bun.spawnSync({
    cmd: [process.execPath, "-e", `await import(${JSON.stringify(preload)}); ${script}`],
    cwd: repoRoot,
    env: { ...env, ...overrides },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return child.stdout.toString().trim();
};

const runPreload = (overrides: NodeJS.ProcessEnv = {}): readonly string[] =>
  runPreloadScript(
    `${dumpRoots}
const child = Bun.spawnSync({ cmd: [process.execPath, "-e", ${JSON.stringify(dumpRoots)}], env: { ...process.env }, stdout: "pipe" });
process.stdout.write(child.stdout); process.exit(child.exitCode);`,
    overrides,
  ).split("\n");

afterEach(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

describe("preserved symlinks outside tests", () => {
  const run = (cmd: string[], cwd: string, value?: string) => {
    const { NODE_PRESERVE_SYMLINKS: _preserveSymlinks, ...env } = process.env;
    const child = Bun.spawnSync(cmd, {
      cwd,
      env: value === undefined ? env : { ...env, NODE_PRESERVE_SYMLINKS: value },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
  };

  test.each([
    { name: "a repo-root bun command with the variable set", cmd: ["-e", "console.log('ran')"], value: "1" },
    {
      name: "a repo-root bun command with --preserve-symlinks",
      cmd: ["--preserve-symlinks", "-e", "console.log('ran')"],
    },
  ])("refuses $name before it runs", ({ cmd, value }) => {
    const child = run([process.execPath, ...cmd], repoRoot, value);
    expect(child.exitCode).toBe(1);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("preserved symlinks");
  });

  test("the source CLI refuses the variable when run from an app folder outside the repo", () => {
    const appDir = mkdtempSync(join(tmpdir(), "lando-source-cli-symlinks-"));
    tempRoots.add(appDir);
    const cli = join(repoRoot, "core/bin/lando.ts");
    const refused = run([process.execPath, cli, "version"], appDir, "1");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("env -u NODE_PRESERVE_SYMLINKS");
    expect(run([process.execPath, cli, "version"], appDir).exitCode).toBe(0);
  });
});

describe("test preload symlink resolution", () => {
  test.each([
    { value: undefined, allowed: true },
    { value: "", allowed: true },
    { value: "0", allowed: true },
    { value: "1", allowed: false },
    { value: "true", allowed: false },
  ])("matches CI with NODE_PRESERVE_SYMLINKS=$value", async ({ value, allowed }) => {
    const root = mkdtempSync(join(tmpdir(), "lando-test-symlinks-"));
    tempRoots.add(root);
    const smokeTest = join(root, "smoke.test.ts");
    const marker = "symlink preload smoke test ran";
    await Bun.write(
      smokeTest,
      `import { test } from "bun:test"; test("smoke", () => { process.stdout.write(${JSON.stringify(marker)}); });`,
    );

    const { NODE_PRESERVE_SYMLINKS: _preserveSymlinks, ...env } = process.env;
    if (value !== undefined) env.NODE_PRESERVE_SYMLINKS = value;
    const child = Bun.spawnSync([process.execPath, "test", smokeTest], {
      cwd: repoRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    const stderr = child.stderr.toString();
    expect(child.exitCode, stderr).toBe(allowed ? 0 : 1);
    const smokeOutput = child.stdout
      .toString()
      .split(/\r?\n/)
      .filter((line) => line === marker);
    expect(smokeOutput).toEqual(allowed ? [marker] : []);
  });
});

describe("test preload roots", () => {
  test("isolates roots under one temp tree when no overrides are supplied", () => {
    const roots = runPreload();
    const parentRoots = roots.slice(0, 4);
    expect(parentRoots).toHaveLength(4);
    expect(new Set(parentRoots.map(dirname)).size).toBe(1);
    expect(parentRoots.every((root) => root.startsWith(join(tmpdir(), "lando-test-roots-")))).toBe(true);
    expect(new Set(parentRoots).size).toBe(4);
    expect(roots.slice(4)).toEqual(parentRoots);
    const first = parentRoots[0];
    if (first !== undefined) expect(existsSync(dirname(first))).toBe(false);
  });

  test("uses distinct temp trees when separate processes load the preload", () => {
    const first = runPreload();
    const second = runPreload();
    expect(first[0]).not.toBe(second[0]);
  });

  for (const key of rootEnvKeys) {
    test(`preserves caller roots when ${key} is supplied`, () => {
      const supplied = join(tmpdir(), "caller-root");
      const roots = runPreload({ [key]: supplied });
      const parentRoots = roots.slice(0, 4);
      expect(parentRoots[rootEnvKeys.indexOf(key)]).toBe(supplied);
      const isolated = parentRoots.filter((_, index) => rootEnvKeys[index] !== key);
      expect(isolated).toHaveLength(3);
      expect(isolated.every((root) => root.startsWith(join(tmpdir(), "lando-test-roots-")))).toBe(true);
      expect(new Set(isolated.map(dirname)).size).toBe(1);
      expect(new Set(isolated).size).toBe(3);
      expect(roots.slice(4)).toEqual(parentRoots);
    });
  }

  describe("roots supplied at their platform default", () => {
    const fakeHome = () => {
      const home = mkdtempSync(join(tmpdir(), "lando-preload-home-"));
      tempRoots.add(home);
      const env = {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_CACHE_HOME: join(home, "cache"),
        XDG_DATA_HOME: join(home, "data"),
        APPDATA: join(home, "roaming"),
        LOCALAPPDATA: join(home, "local"),
      };
      const defaults = resolveLandoRoots({
        env: { ...process.env, ...env },
        sources: { user: false, env: false },
      });
      return { home, env, defaults };
    };
    const slots = {
      LANDO_USER_DATA_ROOT: "userDataRoot",
      LANDO_USER_CACHE_ROOT: "userCacheRoot",
      LANDO_USER_CONF_ROOT: "userConfRoot",
      LANDO_SYSTEM_PLUGIN_ROOT: "systemPluginRoot",
    } as const;
    const expectIsolated = (roots: readonly string[]) => {
      const parentRoots = roots.slice(0, 4);
      expect(parentRoots.every((root) => root.startsWith(join(tmpdir(), "lando-test-roots-")))).toBe(true);
      expect(new Set(parentRoots.map(dirname)).size).toBe(1);
      expect(roots.slice(4)).toEqual(parentRoots);
    };

    for (const key of rootEnvKeys) {
      test(`isolates ${key} when it names the platform default`, () => {
        const { env, defaults } = fakeHome();
        expectIsolated(runPreload({ ...env, [key]: defaults[slots[key]] }));
      });
    }

    test("isolates a symlinked spelling of the default data root", async () => {
      const { home, env, defaults } = fakeHome();
      mkdirSync(defaults.userDataRoot, { recursive: true });
      const alias = join(home, "alias");
      await symlink(dirname(defaults.userDataRoot), alias, "junction");
      const spelled = join(alias, basename(defaults.userDataRoot));
      expectIsolated(runPreload({ ...env, LANDO_USER_DATA_ROOT: spelled }));
    });

    test("keeps the default data root when real roots are explicitly requested", () => {
      const { env, defaults } = fakeHome();
      const roots = runPreload({
        ...env,
        LANDO_USER_DATA_ROOT: defaults.userDataRoot,
        LANDO_TEST_USE_REAL_ROOTS: "1",
      });
      expect(roots[rootEnvKeys.indexOf("LANDO_USER_DATA_ROOT")]).toBe(defaults.userDataRoot);
    });
  });

  test("preserves default resolution when real roots are explicitly requested", () => {
    expect(runPreload({ LANDO_TEST_USE_REAL_ROOTS: "1" })).toEqual(Array(8).fill("<unset>"));
  });

  test("still isolates roots when the real-root flag is not 1", () => {
    const roots = runPreload({ LANDO_TEST_USE_REAL_ROOTS: "0" });
    expect(roots.every((root) => root.startsWith(join(tmpdir(), "lando-test-roots-")))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("test preload umask", () => {
  test.each(["0002", "0077"])("fixtures and CLI children ignore a %s shell umask", (shellUmask) => {
    const dir = mkdtempSync(join(tmpdir(), "lando-preload-umask-"));
    tempRoots.add(dir);
    const smokeTest = join(dir, "smoke.test.ts");
    writeFileSync(
      smokeTest,
      `import { test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
test("smoke", () => {
  mkdirSync(${JSON.stringify(join(dir, "directory"))});
  writeFileSync(${JSON.stringify(join(dir, "executable"))}, "", { mode: 0o755 });
  Bun.spawnSync(["touch", ${JSON.stringify(join(dir, "child"))}]);
});`,
    );
    const child = Bun.spawnSync(
      ["sh", "-c", `umask ${shellUmask}; exec "$@"`, "sh", process.execPath, "test", smokeTest],
      { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const modeOf = (name: string) => statSync(join(dir, name)).mode & 0o777;
    expect({
      directory: modeOf("directory"),
      executable: modeOf("executable"),
      child: modeOf("child"),
    }).toEqual({ directory: 0o755, executable: 0o755, child: 0o644 });
  });
});

describe("test preload Git isolation", () => {
  const dumpGit =
    "console.log(JSON.stringify([process.env.GIT_CONFIG_GLOBAL, process.env.XDG_CONFIG_HOME]));";
  const expectGitEnv = (env: NodeJS.ProcessEnv) =>
    expect(JSON.parse(runPreloadScript(dumpGit, env))).toEqual([env.GIT_CONFIG_GLOBAL, env.XDG_CONFIG_HOME]);

  test("preserves Git and XDG settings with real-root opt-out", () => {
    expectGitEnv({
      LANDO_TEST_USE_REAL_ROOTS: "1",
      GIT_CONFIG_GLOBAL: join(tmpdir(), "caller-gitconfig"),
      XDG_CONFIG_HOME: join(tmpdir(), "caller-xdg"),
    });
  });

  test("preserves the runner's private Git and XDG settings in a preloaded child", async () => {
    await withRunnerOwnedTestRoots({ env: {}, live: false }, async (env) => {
      expect(env.GIT_CONFIG_GLOBAL).toBeDefined();
      expect(env.XDG_CONFIG_HOME).toBeDefined();
      expectGitEnv(env);
    });
  });

  test.each(["lexical", "canonical"])("keeps %s live Git paths with a symlinked TMPDIR", async (kind) => {
    const base = mkdtempSync(join(tmpdir(), "lando-preload-git-"));
    tempRoots.add(base);
    const target = join(await realpath(base), "actual");
    const alias = join(base, "alias");
    mkdirSync(target);
    await symlink(target, alias, "junction");
    const root = mkdtempSync(join(kind === "lexical" ? alias : target, "lando-live-test-roots-"));
    expectGitEnv({ ...tempPodmanRootEnv(root, join(root, "unused.sock")), TMPDIR: alias, TEMP: alias });
  });

  const attemptSetupGitIgnore = `
const { Effect } = await import("effect");
const { planGitGlobalIgnore } = await import("@lando/engine/services/git-global-ignore");
const plan = await Effect.runPromise(planGitGlobalIgnore({
  env: process.env, userDataRoot: process.env.LANDO_USER_DATA_ROOT,
}));
console.log(JSON.stringify(plan.status === "inspected" && plan.install
  ? (await Effect.runPromise(plan.install)).status === "published" : false));`;

  test.skipIf(Bun.which("git") === null)(
    "ordinary setup cannot change runner-shared Git ignores",
    async () => {
      await withRunnerOwnedTestRoots({ env: {}, live: false }, async (env) => {
        expect(runPreloadScript(attemptSetupGitIgnore, env)).toBe("false");
      });
    },
  );

  test("isolates Git even when all Lando roots and the shell profile are supplied", () => {
    const parent = mkdtempSync(join(tmpdir(), "lando-preload-git-home-"));
    tempRoots.add(parent);
    const home = mkdtempSync(join(parent, "lando-live-test-roots-"));
    const env = {
      ...Object.fromEntries(rootEnvKeys.map((key) => [key, join(home, key.toLowerCase())])),
      LANDO_SHELL_PROFILE: join(home, "profile"),
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      XDG_CONFIG_HOME: join(home, "xdg"),
    };
    const excludes = join(env.XDG_CONFIG_HOME, "git", "ignore");
    mkdirSync(dirname(excludes), { recursive: true });
    writeFileSync(excludes, "host-only\n");
    writeFileSync(env.GIT_CONFIG_GLOBAL, "[core]\n\texcludesFile = ~/xdg/git/ignore\n");

    const [gitConfig, xdg] = JSON.parse(runPreloadScript(dumpGit, env));
    expect(gitConfig).not.toBe(env.GIT_CONFIG_GLOBAL);
    expect(xdg).not.toBe(env.XDG_CONFIG_HOME);
    if (Bun.which("git") !== null) expect(runPreloadScript(attemptSetupGitIgnore, env)).toBe("false");
    expect(readFileSync(excludes, "utf8")).toBe("host-only\n");
  });
});

describe("test preload live environment admission", () => {
  const liveVariables = {
    LANDO_GUIDE_E2E: "1",
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando-live",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman-live.sock",
    LANDO_TEST_DOCKER_SOCKET: "/tmp/docker-live.sock",
    LANDO_TEST_WINDOWS_DOCKER_SOCKET: "//./pipe/docker_engine",
  } as const;
  const liveKeys = Object.keys(liveVariables);
  const dump = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(liveKeys)}.map((key) => [key, process.env[key] ?? null]))));`;
  const run = (overrides: NodeJS.ProcessEnv) => {
    const env = { ...process.env };
    for (const key of [...liveKeys, "LANDO_TEST_LIVE", "LANDO_TEST_USE_REAL_ROOTS"]) delete env[key];
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `await import(${JSON.stringify(preload)}); ${dump}
const child = Bun.spawnSync({ cmd: [process.execPath, "-e", ${JSON.stringify(dump)}], env: { ...process.env }, stdout: "pipe" });
process.stdout.write(child.stdout);`,
      ],
      cwd: repoRoot,
      env: { ...env, ...overrides },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const parsed = child.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    return { parsed, stderr: child.stderr.toString() };
  };
  const absent = Object.fromEntries(liveKeys.map((key) => [key, null]));

  test("removes live provider opt-ins from the process and a child without the marker", () => {
    const { parsed, stderr } = run(liveVariables);
    expect(parsed).toEqual([absent, absent]);
    const lines = stderr.trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    for (const key of liveKeys) expect(lines[0]).toContain(key);
    expect(lines[0]).toContain("LANDO_TEST_LIVE=1");
  });

  test("keeps live provider opt-ins with the marker", () => {
    const { parsed, stderr } = run({ ...liveVariables, LANDO_TEST_LIVE: "1" });
    expect(parsed).toEqual([liveVariables, liveVariables]);
    expect(stderr).not.toContain("ignored");
  });
});

describe("test preload engine composition", () => {
  test("loads bundled plugins only when a test first reads the composition, keeping a value a test installed", () => {
    const roots = mkdtempSync(join(tmpdir(), "lando-test-composition-"));
    tempRoots.add(roots);
    const bundled = join(repoRoot, "core/src/runtime/bundled-plugins.ts");
    const composition = join(repoRoot, "engine/src/composition.ts");
    const script = `await import(${JSON.stringify(preload)});
const loaded = () => require.resolve(${JSON.stringify(bundled)}) in require.cache;
const before = loaded();
const lazy = globalThis.__landoEngineCompositionInputs;
const installed = { bundledPluginModules: [] };
globalThis.__landoEngineCompositionInputs = installed;
const plugins = lazy.bundledPluginModules.length;
const kept = globalThis.__landoEngineCompositionInputs === installed;
globalThis.__landoEngineCompositionInputs = lazy;
const { bundledPluginModules } = await import(${JSON.stringify(composition)});
console.log(JSON.stringify({ before, after: loaded(), plugins, kept, read: bundledPluginModules().length }));`;
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of rootEnvKeys) env[key] = join(roots, key.toLowerCase());
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: repoRoot,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const result = JSON.parse(child.stdout.toString());
    expect(result.before).toBe(false);
    expect(result.after).toBe(true);
    expect(result.plugins).toBeGreaterThan(0);
    expect(result.kept).toBe(true);
    expect(result.read).toBe(result.plugins);
  });
});
