import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripSecretInitAnswers } from "../../src/cli/commands/init.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-init-prompts-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

interface RunOptions {
  readonly stdin?: string;
}

const runCli = async (
  args: ReadonlyArray<string>,
  cwd: string,
  options: RunOptions = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    env: { ...process.env, LANDO_USER_DATA_ROOT: join(cwd, "lando-data") },
    stdout: "pipe",
    stderr: "pipe",
    stdin: options.stdin === undefined ? "ignore" : "pipe",
  });
  if (options.stdin !== undefined && proc.stdin !== undefined) {
    const writer = proc.stdin;
    writer.write(options.stdin);
    writer.end();
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const flatten = (text: string): string => text.replace(/\s+/g, " ").trim();

describe("lando init — answers and prompting", () => {
  test("public init answers omit collected secret prompt values", () => {
    const marker = "SECRET_MARKER_9f3a";
    const result = stripSecretInitAnswers(
      [
        { name: "name", type: "text", message: "Name" },
        {
          name: "token",
          type: "secret",
          message: "Token",
          disposition: { kind: "secret-store", field: "api.token" },
        },
      ],
      { name: "safe", token: marker },
    );
    expect(result).toEqual({ name: "safe" });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  test("--answer name=<value> scaffolds without prompting (non-interactive)", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--no-interactive", "--answer=name=via-answer"], dir);
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      expect(result.stdout).toContain("Created via-answer at");
    });
  });

  test("--answers file supplies recipe answers below explicit --answer values", async () => {
    await withTempCwd(async (dir) => {
      const answersFile = join(dir, "answers.json");
      await writeFile(answersFile, JSON.stringify({ name: "from-file" }), "utf8");

      const result = await runCli(
        [
          "init",
          "explicit-app",
          "--recipe=node-postgres",
          "--no-interactive",
          "--answers",
          answersFile,
          "--answer",
          "name=explicit-app",
        ],
        dir,
      );

      expect(result.exitCode).toBe(0);
      expect(await Bun.file(join(dir, "explicit-app", ".lando.yml")).exists()).toBe(true);
      expect(result.stdout).toContain("Created explicit-app at");
    });
  });

  test("--no-interactive without --name uses the current folder name", async () => {
    await withTempCwd(async (dir) => {
      const appDir = join(dir, "my-site");
      await mkdir(appDir);
      const result = await runCli(["init", "--recipe=empty", "--no-interactive"], appDir);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Created my-site at");
      expect(await Bun.file(join(appDir, ".lando.yml")).text()).toContain("name: my-site");
    });
  });

  test("interactive blank name uses the current folder name", async () => {
    await withTempCwd(async (dir) => {
      const appDir = join(dir, "blank-default");
      await mkdir(appDir);
      const result = await runCli(["init", "--recipe=empty", "--interactive"], appDir, { stdin: "\n" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Created blank-default at");
      expect(await Bun.file(join(appDir, ".lando.yml")).text()).toContain("name: blank-default");
    });
  });

  test("--no-interactive with an invalid --answer raises RecipePromptValidationError", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["init", "--no-interactive", "--answer=name=Bad Name"], dir);
      expect(result.exitCode).toBe(1);
      const stderr = flatten(result.stderr);
      expect(stderr).toContain('Invalid value for prompt "name"');
      expect(stderr).toContain("App name must be lowercase kebab-case.");
    });
  });

  test("a zero-option recipe rejects an undeclared answer", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(
        [
          "init",
          "--recipe=node-ts",
          "--no-interactive",
          "--format=json",
          "--answer=name=zero-options",
          "--answer=node=22",
        ],
        dir,
      );
      expect(result.exitCode).toBe(1);
      const envelope = JSON.parse(result.stdout) as {
        readonly ok: boolean;
        readonly error?: { readonly _tag?: string; readonly stage?: string };
      };
      expect(envelope).toMatchObject({
        ok: false,
        error: { _tag: "RecipeInitBlockedError", stage: "validate" },
      });
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(false);
    });
  });

  test("a recipe with declared options rejects an undeclared extra answer", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(
        [
          "init",
          "--recipe=lamp",
          "--no-interactive",
          "--format=json",
          "--answer=name=extended-options",
          "--answer=metadata=kept",
        ],
        dir,
      );
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        error: { _tag: "RecipeInitBlockedError", stage: "validate" },
      });
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(false);
    });
  });

  test("interactive: re-prompts on validation failure, then succeeds", async () => {
    await withTempCwd(async (dir) => {
      const scriptedStdin = "Bad Name\ngood-name\n";
      const result = await runCli(["init", "--recipe=empty", "--interactive"], dir, { stdin: scriptedStdin });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Created good-name at");
      expect(await Bun.file(join(dir, ".lando.yml")).exists()).toBe(true);
      const transcript = flatten(`${result.stdout}\n${result.stderr}`);
      expect(transcript).toContain("App name must be lowercase kebab-case.");
    });
  });

  test("enforces constraints referencing earlier promptless required and optional options", async () => {
    await withTempCwd(async (dir) => {
      const recipeDir = join(dir, "promptless-ref");
      await Bun.write(
        join(recipeDir, "recipe.yml"),
        [
          "id: promptless-ref",
          "title: Promptless Ref",
          "description: Constrained option depends on earlier promptless options.",
          "version: 1.0.0",
          "options:",
          "  major:",
          "    type:",
          "      kind: enum",
          '      values: ["11", "12"]',
          '    default: "11"',
          "  strict:",
          "    type:",
          "      kind: optional",
          "      inner:",
          "        kind: boolean",
          "    default: false",
          "  php:",
          "    type:",
          "      kind: enum",
          '      values: ["8.4", "8.5"]',
          '    default: "8.4"',
          "    constraints:",
          "      - when: '{{ or(eq(options.major, \"12\"), default(options.strict, false)) }}'",
          '        exclude: ["8.4"]',
          '        message: "Requires PHP 8.5."',
          "    prompt:",
          "      message: PHP version",
          "config:",
          '  lando: "^4"',
          "  services:",
          "    appserver:",
          '      type: "php:{{ recipe.php }}"',
          "",
        ].join("\n"),
      );

      const promoted = await runCli(
        ["init", "app-major", `--recipe=${recipeDir}`, "--yes", "--no-interactive", "--answer=major=12"],
        dir,
      );
      expect(promoted.exitCode, promoted.stderr).toBe(0);
      expect(await Bun.file(join(dir, "app-major", ".lando.yml")).text()).toContain('php: "8.5"');

      const rejected = await runCli(
        [
          "init",
          "app-strict",
          `--recipe=${recipeDir}`,
          "--yes",
          "--no-interactive",
          "--format=json",
          "--answer=strict=true",
          "--answer=php=8.4",
        ],
        dir,
      );
      expect(rejected.exitCode).toBe(1);
      expect(JSON.parse(rejected.stdout)).toMatchObject({
        ok: false,
        error: { _tag: "PromptValidationError", issue: "Requires PHP 8.5." },
      });
    });
  });
});
