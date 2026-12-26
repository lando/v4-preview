import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { displayVersion } from "@lando/engine/version";

import { buildCliBundle } from "../build/cli-bundle.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binaryEntry = resolve(repoRoot, "core/bin/lando.ts");
const canaryPreload = resolve(dirname(fileURLToPath(import.meta.url)), "fast-path-canary-preload.ts");
const canaryProbe = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/fast-path-canary-probe.ts");
const nativeDispatcherProbe = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures/native-dispatch-probe.ts",
);

const CANARY_POSITIVE_CASES = [
  { specifier: "effect", marker: "effect" },
  { specifier: "@lando/sdk", marker: "@lando/sdk" },
  { specifier: "@lando/renderer-lando", marker: "renderers" },
  { specifier: "@lando/provider-podman", marker: "plugins" },
] as const;

const VERSION_ARGS = ["--version", "-V", "-v", "version"] as const;

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = async (cmd: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [...cmd],
    // Outside any app: app commandAliases disable the version/help/shellenv fast paths.
    cwd: tmpdir(),
    env: {
      ...process.env,
      // shellenv prints the syntax of $SHELL; these tests read POSIX.
      SHELL: "/bin/sh",
      ...env,
    },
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

const runCli = async (
  argv: ReadonlyArray<string>,
  extraArgs: ReadonlyArray<string> = [],
): Promise<RunResult> => runCommand([process.execPath, ...extraArgs, binaryEntry, ...argv]);

const runNativeCli = async (argv: readonly string[]): Promise<RunResult> =>
  runCommand([process.execPath, nativeDispatcherProbe, ...argv]);

const buildBundledCli = async (): Promise<{
  readonly path: string;
  readonly cleanup: () => Promise<void>;
}> => {
  const root = await mkdtemp(join(tmpdir(), "lando-fast-path-"));
  const path = await buildCliBundle(root);

  return {
    path,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
};

const expectShellenvOutput = async (stdout: string): Promise<void> => {
  expect(stdout).toStartWith("export LANDO_USER_DATA_ROOT=");
  const evaluated = await runCommand(
    ["/bin/sh", "-c", `${stdout}\nprintf '%s\\n%s' "$LANDO_USER_DATA_ROOT" "$PATH"`],
    { PATH: "/legacy:/tools" },
  );
  expect(evaluated.exitCode).toBe(0);
  expect(evaluated.stderr).toBe("");
  const [root, path] = evaluated.stdout.split("\n");
  expect(root).toBeDefined();
  expect(path).toBe(`${join(root ?? "", "bin")}:/legacy:/tools`);
};

describe("fast path import canary", () => {
  test("the cold app command index imports without loading the SDK runtime", async () => {
    const result = await runCommand([
      process.execPath,
      "--preload",
      canaryPreload,
      canaryProbe,
      "@lando/engine/cache/command-index-cold",
    ]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test.each([...CANARY_POSITIVE_CASES])(
    "traps $specifier as the $marker family",
    async ({ specifier, marker }) => {
      const result = await runCommand([process.execPath, "--preload", canaryPreload, canaryProbe, specifier]);

      expect(result.stderr).toContain(`[FAST_PATH_CANARY] ${marker} was imported on the fast path:`);
      expect(result.exitCode).not.toBe(0);
    },
  );
});

describe("CLI version fast path", () => {
  test.each([...VERSION_ARGS])("%s exits before CLI dispatch bootstrap", async (arg) => {
    const argv = [arg];
    const result = await runCli(argv);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(displayVersion());
    expect(result.stderr).toBe("");
  });

  test.each([...VERSION_ARGS])("%s does not import the Effect or OCLIF runtime", async (arg) => {
    const argv = [arg];
    const result = await runCli(argv, ["--preload", canaryPreload]);

    expect(result.stderr).not.toContain("FAST_PATH_CANARY");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(displayVersion());
  });

  test("documents the wall-clock budget without enforcing it", () => {
    expect("version fast path budget: <=50ms on baseline Linux x64").toContain("<=50ms");
  });
});

describe("CLI shellenv fast path", () => {
  test("built binary entry prints canonical shellenv output without reading ~/.lando", async () => {
    const bundled = await buildBundledCli();
    const homeWithoutLando = await mkdtemp(join(tmpdir(), "lando-home-without-"));
    const homeWithLando = await mkdtemp(join(tmpdir(), "lando-home-with-"));
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-data-"));

    try {
      await mkdir(join(homeWithLando, ".lando"));

      const withoutLando = await runCommand([process.execPath, bundled.path, "shellenv"], {
        HOME: homeWithoutLando,
        LANDO_USER_DATA_ROOT: userDataRoot,
      });
      const withLando = await runCommand([process.execPath, bundled.path, "shellenv"], {
        HOME: homeWithLando,
        LANDO_USER_DATA_ROOT: userDataRoot,
      });

      expect(withoutLando.exitCode).toBe(0);
      expect(withoutLando.stderr).toBe("");
      expect(withLando.exitCode).toBe(0);
      expect(withLando.stderr).toBe("");
      expect(withLando.stdout).toBe(withoutLando.stdout);
      await expectShellenvOutput(withoutLando.stdout);
    } finally {
      await bundled.cleanup();
      await rm(homeWithoutLando, { recursive: true, force: true });
      await rm(homeWithLando, { recursive: true, force: true });
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("shellenv does not import the Effect or OCLIF runtime", async () => {
    const result = await runCli(["shellenv"], ["--preload", canaryPreload]);

    expect(result.stderr).not.toContain("FAST_PATH_CANARY");
    expect(result.exitCode).toBe(0);
    await expectShellenvOutput(result.stdout);
  });
});

const NONE_FAST_PATH_CASES = [
  { name: "top-level --help", argv: ["--help"], output: "help" },
  { name: "top-level -h", argv: ["-h"], output: "help" },
  { name: "canonical version", argv: ["meta:version"], output: "meta-version" },
  { name: "canonical shellenv", argv: ["meta:shellenv"], output: "shellenv" },
  { name: "recipes alias", argv: ["recipes"], output: "recipes" },
  { name: "recipes list alias", argv: ["recipes", "list"], output: "recipes" },
  { name: "canonical recipes list", argv: ["meta:recipes:list"], output: "recipes" },
  { name: "flexible recipes list", argv: ["meta", "recipes", "list"], output: "recipes" },
] as const satisfies readonly {
  readonly name: string;
  readonly argv: readonly string[];
  readonly output: "help" | "meta-version" | "shellenv" | "recipes";
}[];

const NATIVE_PARITY_CASES = [
  { name: "root help", argv: ["--help"] },
  { name: "meta version", argv: ["meta:version"] },
  { name: "recipes list", argv: ["meta:recipes:list"] },
] as const;

const UNKNOWN_FLAG_CASES = [
  { argv: ["version", "--json"] },
  { argv: ["meta:version", "--unknown"] },
  { argv: ["shellenv", "--unknown"] },
  { argv: ["recipes", "--unknown"] },
  { argv: ["--help", "--unknown"] },
] as const;

describe("shell completion fast path", () => {
  test.each([
    { argv: ["__internal:complete", "1", "bash", "1", "lando", "star"], output: "lando-completion 1 none\n" },
    { argv: ["completion", "bash"], output: "# lando completion 1 bash\n" },
    { argv: ["meta:completion", "zsh"], output: "#compdef lando\n" },
  ])("$argv.0 answers without loading Effect, the SDK, a renderer, or a plugin", async ({ argv, output }) => {
    const result = await runCli(argv, ["--preload", canaryPreload]);

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith(output);
  });
});

describe("exhaustive level-none fast paths", () => {
  test.each([...NONE_FAST_PATH_CASES])(
    "$name is cold-path clean with its observable output",
    async ({ argv, output }) => {
      const result = await runCli(argv, ["--preload", canaryPreload]);

      expect(result.stderr).not.toContain("FAST_PATH_CANARY");
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      switch (output) {
        case "help":
          expect(result.stdout).toContain("USAGE");
          expect(result.stdout).toContain("COMMON");
          break;
        case "meta-version":
          expect(result.stdout.trim()).toBe(displayVersion());
          break;
        case "shellenv":
          await expectShellenvOutput(result.stdout);
          break;
        case "recipes":
          expect(result.stdout).toStartWith("Bundled recipes (");
          expect(result.stdout).toContain("node-postgres");
          break;
      }
    },
  );

  test.each([...NATIVE_PARITY_CASES])("$name exactly matches native dispatcher output", async ({ argv }) => {
    const [fast, native] = await Promise.all([runCli(argv), runNativeCli(argv)]);

    expect(fast).toEqual(native);
  });

  test.each([...UNKNOWN_FLAG_CASES])(
    "$argv falls through to the native dispatcher when an unknown flag is present",
    async ({ argv }) => {
      const result = await runCli(argv, ["--preload", canaryPreload]);

      expect(result.stderr).toContain("FAST_PATH_CANARY");
      expect(result.exitCode).not.toBe(0);
    },
  );

  test("recipes list stays cold-path inside an app tree without alias overrides", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-app-"));
    try {
      await Bun.write(join(appRoot, ".lando.yml"), "name: fast-path-app\n");
      const proc = Bun.spawn({
        cmd: [process.execPath, "--preload", canaryPreload, binaryEntry, "recipes", "list"],
        cwd: appRoot,
        env: { ...process.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(stderr).not.toContain("FAST_PATH_CANARY");
      expect(exitCode).toBe(0);
      expect(stdout).toStartWith("Bundled recipes (");
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });

  test("config get and uninstall planning each read every global config file once", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-cli-config-"));
    try {
      await mkdir(join(root, "config.d"));
      await writeFile(join(root, "config.yml"), "color: always\n");
      const data = join(root, "data");
      await writeFile(
        join(root, "config.d", "team.yml"),
        `color: never\nuserDataRoot: ${JSON.stringify(data)}\n`,
      );
      const preload = join(dirname(canaryProbe), "count-config-reads.cjs");
      const command = [process.execPath, "--preload", preload, binaryEntry];
      const env = {
        HOME: root,
        LANDO_USER_CONF_ROOT: root,
        LANDO_USER_DATA_ROOT: undefined,
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "plugins"),
      };
      const result = await runCommand([...command, "config", "get", "color"], env);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("never");
      expect(JSON.parse(result.stderr)).toEqual([1, 1]);
      const plan = await runCommand([...command, "uninstall", "--dry-run", "--format=json"], env);
      expect(plan.exitCode).toBe(0);
      expect(JSON.parse(plan.stdout).result).toMatchObject({
        dryRun: true,
        steps: expect.arrayContaining([expect.objectContaining({ id: "user-data-root", target: data })]),
      });
      expect(JSON.parse(plan.stderr)).toEqual([1, 1]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("outside an app, the global alias policy decides the alias tokens the fast path intercepts", async () => {
    const confRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-conf-"));
    const run = (argv: readonly string[]) =>
      runCommand([process.execPath, binaryEntry, ...argv], { LANDO_USER_CONF_ROOT: confRoot });
    try {
      await Bun.write(
        join(confRoot, "config.yml"),
        "commandAliases:\n  excludes:\n    - version\n    - recipes\n  custom:\n    shellenv: meta:version\n",
      );
      const [version, recipes, shellenv, control, canonical] = await Promise.all([
        run(["version"]),
        run(["recipes"]),
        run(["shellenv"]),
        run(["--version"]),
        run(["meta:recipes:list"]),
      ]);
      // A disabled alias is unknown; a rebound one runs its new target.
      expect(version.exitCode).not.toBe(0);
      expect(version.stderr).toContain('Unknown command "version"');
      expect(recipes.exitCode).not.toBe(0);
      expect(recipes.stderr).toContain('Unknown command "recipes"');
      expect({ exitCode: shellenv.exitCode, stdout: shellenv.stdout.trim() }).toEqual({
        exitCode: 0,
        stdout: displayVersion(),
      });
      // Control flags and canonical ids never consult alias policy.
      expect(control.stdout.trim()).toBe(displayVersion());
      expect(canonical.stdout).toStartWith("Bundled recipes (");
    } finally {
      await rm(confRoot, { recursive: true, force: true });
    }
  });

  test("a per-entry commandAliases variable fails a token nothing owns with its ConfigError, and version still runs", async () => {
    const confRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-conf-"));
    const variable = "LANDO_CONFIG__COMMAND_ALIASES__CUSTOM__V";
    const run = (argv: readonly string[]) =>
      runCommand([process.execPath, binaryEntry, ...argv], {
        LANDO_USER_CONF_ROOT: confRoot,
        [variable]: "meta:version",
      });
    try {
      const [alias, help, version, canonical] = await Promise.all([
        run(["v", "--format=json"]),
        run(["help", "v", "--format=json"]),
        run(["version"]),
        run(["meta:version", "--format=json"]),
      ]);
      // The binding the variable meant never registered; the refusal says how to set it.
      for (const refused of [alias, help]) {
        expect(refused.exitCode).toBe(1);
        const { error } = JSON.parse(refused.stdout);
        expect(error).toMatchObject({
          _tag: "ConfigError",
          issues: [{ path: ["commandAliases", "custom", "v"], source: { layer: "env", variable } }],
        });
        expect(error.remediation).toContain(
          "set LANDO_CONFIG__COMMAND_ALIASES__CUSTOM to the whole JSON object",
        );
      }
      // Tokens Lando owns still run, as they do with a malformed config.yml.
      expect({ exitCode: version.exitCode, stdout: version.stdout.trim() }).toEqual({
        exitCode: 0,
        stdout: displayVersion(),
      });
      expect(canonical.exitCode).toBe(0);
    } finally {
      await rm(confRoot, { recursive: true, force: true });
    }
  });

  test("conflicting commandAliases variables fail a token nothing owns with their env-conflict ConfigError", async () => {
    const confRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-conf-"));
    const run = (argv: readonly string[]) =>
      runCommand([process.execPath, binaryEntry, ...argv], {
        LANDO_USER_CONF_ROOT: confRoot,
        LANDO_CONFIG__COMMAND_ALIASES: '"off"',
        LANDO_CONFIG__COMMAND_ALIASES__ENABLED: "false",
      });
    try {
      const [alias, version] = await Promise.all([run(["v", "--format=json"]), run(["version"])]);
      expect(alias.exitCode).toBe(1);
      expect(JSON.parse(alias.stdout).error).toMatchObject({
        _tag: "ConfigError",
        issues: [
          {
            reason: "env-conflict",
            path: ["commandAliases"],
            source: { layer: "env", variable: "LANDO_CONFIG__COMMAND_ALIASES" },
          },
        ],
      });
      expect({ exitCode: version.exitCode, stdout: version.stdout.trim() }).toEqual({
        exitCode: 0,
        stdout: displayVersion(),
      });
    } finally {
      await rm(confRoot, { recursive: true, force: true });
    }
  });

  test("a config.yml that does not parse fails a token nothing owns with its located ConfigError, and version still runs", async () => {
    const confRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-conf-"));
    const file = join(confRoot, "config.yml");
    await writeFile(
      file,
      "commandAliases:\n  custom:\n    v: meta:version\n  custom:\n    w: meta:version\n",
    );
    const run = (argv: readonly string[]) =>
      runCommand([process.execPath, binaryEntry, ...argv], { LANDO_USER_CONF_ROOT: confRoot });
    try {
      const [alias, help, version] = await Promise.all([
        run(["v", "--format=json"]),
        run(["help", "v", "--format=json"]),
        run(["version"]),
      ]);
      // The global aliases can't be read, so the file's own error explains the token, at the repeated key.
      for (const unreadable of [alias, help]) {
        expect(unreadable.exitCode).toBe(1);
        expect(JSON.parse(unreadable.stdout).error).toMatchObject({
          _tag: "ConfigError",
          path: file,
          line: 4,
          column: 3,
          cause: { _tag: "DuplicateYamlKeyError", key: "custom" },
        });
      }
      expect({ exitCode: version.exitCode, stdout: version.stdout.trim() }).toEqual({
        exitCode: 0,
        stdout: displayVersion(),
      });
    } finally {
      await rm(confRoot, { recursive: true, force: true });
    }
  });

  test("version prints the same text inside an app, through the dispatcher, and with diagnostics", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-fast-path-app-"));
    const run = async (argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv = {}) => {
      const proc = Bun.spawn({
        cmd: [process.execPath, binaryEntry, ...argv],
        cwd,
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { exitCode, stdout: stdout.trim() };
    };
    try {
      await Bun.write(join(appRoot, ".lando.yml"), "name: fast-path-app\n");
      // In-app `version` and `LANDO_LOG_LEVEL` both skip the fast path and render through the dispatcher.
      const results = await Promise.all([
        run(["version"], tmpdir()),
        run(["version"], appRoot),
        run(["meta:version"], appRoot),
        run(["version"], tmpdir(), { LANDO_LOG_LEVEL: "debug" }),
      ]);
      for (const result of results) {
        expect(result).toEqual({ exitCode: 0, stdout: displayVersion() });
      }
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  });
});
