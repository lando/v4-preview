import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const coreRoot = resolve(import.meta.dirname, "../..");
const sourceCliPath = resolve(coreRoot, "bin/lando.ts");
const bunBinDir = dirname(process.execPath);
const spawnPath = `${bunBinDir}${delimiter}${process.env.PATH ?? ""}`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions must match the terminal escape byte.
const chromaticSgr = /\x1b\[(?:\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|[34]8(?:;\d+)+)(?:;\d+)*m/;

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = async (
  cmd: Array<string>,
  env: Readonly<Record<string, string>> = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd,
    cwd: coreRoot,
    env: { ...scrubbedEnv, PATH: spawnPath, ...env },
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

const scrubbedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(LANDO_|NO_COLOR$|FORCE_COLOR$|CLICOLOR(?:_FORCE)?$|TERM$|CI$)/i.test(key),
  ),
) as Record<string, string>;

let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-color-force-"));
});

afterAll(async () => {
  if (root.length > 0) await rm(root, { recursive: true, force: true });
});

const isolationEnv = (overrides: Record<string, string> = {}): Record<string, string> => ({
  LANDO_USER_DATA_ROOT: join(root, "data"),
  LANDO_USER_CACHE_ROOT: join(root, "cache"),
  LANDO_USER_CONF_ROOT: join(root, "conf"),
  LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
  TERM: "xterm-256color",
  ...overrides,
});

describe("host color force on a piped CLI", () => {
  test.each(["CLICOLOR_FORCE", "FORCE_COLOR"])(
    "keeps --format=json stdout ANSI-free with %s",
    async (variable) => {
      const result = await runCommand(
        [process.execPath, sourceCliPath, "version", "--format=json"],
        isolationEnv({ [variable]: "1" }),
      );
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).not.toContain("\x1b[");
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: "meta:version" });
    },
    30_000,
  );

  test.each([
    [{ CLICOLOR_FORCE: "1" }, true],
    [{ FORCE_COLOR: "1" }, true],
    [{ FORCE_COLOR: "0" }, false],
    [{ FORCE_COLOR: "1", NO_COLOR: "1" }, false],
    [{ CLICOLOR_FORCE: "1", NO_COLOR: "1" }, false],
  ] as const)(
    "styles piped help according to %j",
    async (env, colored) => {
      const result = await runCommand([process.execPath, sourceCliPath, "--help"], isolationEnv(env));
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      expect(chromaticSgr.test(result.stdout)).toBe(colored);
    },
    30_000,
  );

  test.each([true, false])(
    "dims piped failure details only with forced color (%s)",
    async (force) => {
      const result = await runCommand(
        [process.execPath, sourceCliPath, "absolutely-no-such-command"],
        isolationEnv(force ? { FORCE_COLOR: "1" } : {}),
      );
      expect(result.exitCode).toBe(2);
      expect(result.stderr.includes("\x1b[2mcode: UnknownCommandError")).toBe(force);
      expect(result.stderr).toContain("UnknownCommandError");
    },
    30_000,
  );
});
