import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripAnsi } from "@lando/renderer/console-layout";
import { StreamFrame } from "@lando/sdk/schema";
import * as Schema from "effect/Schema";
import { withFifoChild } from "../cli/stdio-file-status-support.ts";
import { runCaptured } from "./fixtures/host-execution-process.ts";
import { removeAcceptanceRoot } from "./fixtures/opentui-acceptance-cleanup.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const windows = process.platform === "win32";
const toolText = "HOST_RENDERER_ACCEPTANCE";
// Match color parameters anywhere in an SGR, including combined bold/color sequences.
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI acceptance must match the terminal escape byte.
const chromaticSgr = /\x1b\[(?:\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|[34]8(?:;\d+)+)(?:;\d+)*m/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Detect cursor movement and erase escape sequences.
const rewind = /\x1b\[[\d;]*[AFHJK]/;

describe.skipIf(suppliedBinary === undefined)("supplied compiled renderer output", () => {
  let root = "";
  let binary = "";
  let app = "";
  let env: NodeJS.ProcessEnv = {};

  const runPty = async (args: readonly string[], overrides: NodeJS.ProcessEnv, cwd = app, cols = 160) => {
    let output = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn({
      cmd: [binary, ...args],
      cwd,
      env: { ...env, ...overrides },
      timeout: 15_000,
      terminal: {
        cols,
        rows: 30,
        data: (terminal, bytes) => {
          output += decoder.decode(bytes, { stream: true });
          if (output.length > 128 * 1024) terminal.close();
        },
      },
    });
    try {
      const exitCode = await child.exited;
      output += decoder.decode();
      expect(output.length).toBeLessThanOrEqual(128 * 1024);
      expect(exitCode, output).toBe(0);
      return output;
    } finally {
      child.terminal?.close();
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  };

  beforeAll(async () => {
    if (suppliedBinary === undefined || suppliedBinary === "")
      throw new Error("Supply a native binary with LANDO_TEST_COMPILED_CLI");
    const source = resolve(suppliedBinary);
    if (!(await stat(source)).isFile()) throw new Error(`Supplied compiled CLI is not a file: ${source}`);
    root = await mkdtemp(join(tmpdir(), "lando-renderer-compiled-"));
    app = join(root, "app");
    await mkdir(app);
    binary = join(root, windows ? "lando.exe" : "lando");
    await copyFile(source, binary);
    // Neither ambient Lando configuration nor forced color owns these runs.
    env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(LANDO_|BUN_|PWD$|NO_COLOR$|FORCE_COLOR$|CLICOLOR(?:_FORCE)?$|TERM$|CI$)/i.test(key),
      ),
    );
    Object.assign(env, {
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
      TERM: "xterm-256color",
    });
    await writeFile(
      join(app, ".lando.yml"),
      Bun.YAML.stringify(
        {
          name: "renderer-compiled",
          tooling: { "host-plain": { service: ":host", cmd: `echo ${toolText}` } },
        },
        null,
        2,
      ),
    );
    const consent = await runCaptured([binary, "app:trust", "--format=json"], app, env);
    expect(consent.exitCode, consent.stderr + consent.stdout).toBe(0);
    const refresh = await runCaptured([binary, "app:cache:refresh", "--format=json"], app, env);
    expect(refresh.exitCode, refresh.stderr + refresh.stdout).toBe(0);
  }, 40_000);

  afterAll(async () => {
    if (root !== "") await removeAcceptanceRoot(root);
  });

  test.each([
    ["root help", ["--help"]],
    ["version help", ["version", "--help"]],
    ["all help", ["help", "--all"]],
  ] as const)("preserves supplied compiled %s text with forced color", async (label, args) => {
    const plain = await runCaptured([binary, ...args, "--color=never"], root, env);
    const styled = await runCaptured([binary, ...args, "--color=always"], root, env);
    expect(plain.exitCode, `--color=never: ${plain.stderr}`).toBe(0);
    expect(styled.exitCode, `--color=always: ${styled.stderr}`).toBe(0);
    expect(plain.stdout).not.toContain("\x1b");
    expect(styled.stdout).toContain("\x1b[2mUSAGE");
    expect(styled.stdout).toContain("\x1b[36mlando ");
    expect(stripAnsi(styled.stdout), "forced color changes only styling").toBe(plain.stdout);
    if (label === "root help") {
      const row = styled.stdout
        .split("\n")
        .find((line) => stripAnsi(line).trimStart().startsWith("lando help --all"));
      expect(row, "cyan command and flag in the help index").toContain("\x1b[36mlando help --all");
      expect(row, "dim description in the same help row").toContain("\x1b[2mEvery command and alias");
    }
  });

  test.skipIf(windows)(
    "shows mixed Landofile layers and the summary hint in a narrow terminal",
    async () => {
      const cwd = join(root, "layers");
      await mkdir(cwd);
      await writeFile(join(cwd, ".lando.dist.yml"), "name: layers\n");
      const services = Array.from({ length: 30 }, (_, i) => `  web${i}:\n    image: nginx\n`).join("");
      await writeFile(join(cwd, ".lando.yml"), `services:\n${services}`);
      await writeFile(
        join(cwd, ".lando.local.ts"),
        'export default { services: { web0: { image: "alpine" } } };',
      );
      const consent = await runCaptured([binary, "app:trust", "--format=json"], cwd, env);
      expect(consent.exitCode, consent.stderr + consent.stdout).toBe(0);
      const panel = async (...args: string[]) =>
        stripAnsi(await runPty(["app:config", ...args], { NO_COLOR: "1" }, cwd, 40));
      const full = await panel();
      const summary = await panel("--summary");
      for (const output of [full, summary]) {
        expect(output).toMatch(
          /Layers\s*:\s*\.lando\.dist\.yml,[\s│]*\.lando\.yml,[\s│]*\.lando\.local\.ts/u,
        );
        expect(output).not.toContain(cwd);
      }
      expect(full).toContain("image: alpine");
      expect(full).toContain("web29:");
      expect(full).toContain("--summary or --path services.web");
      expect(summary).toContain("web0, web1, web2 (+27 more)");
      expect(summary).not.toContain("image:");
      expect(summary.split("\n").length).toBeLessThan(12);
    },
    60_000,
  );

  // Bun terminal spawning is POSIX-only, matching the compiled host-execution harness.
  describe.skipIf(windows)("POSIX PTY color policy", () => {
    test("keeps help colored on a capable terminal", async () => {
      // Given / When
      const output = await runPty(["--help"], { TERM: "xterm-256color" });
      // Then
      expect([...output.matchAll(chromaticSgr)].length, output).toBeGreaterThan(0);
    }, 20_000);

    for (const args of [["--help"], ["host-plain"]]) {
      test(`honors NO_COLOR for ${args[0]}`, async () => {
        // Given / When
        const output = await runPty(args, { TERM: "xterm-256color", NO_COLOR: "1" });
        // Then
        expect([...output.matchAll(chromaticSgr)], output).toHaveLength(0);
        if (args[0] === "host-plain") expect(output).toContain(toolText);
      }, 20_000);

      test(`avoids color and rewinds with TERM=dumb for ${args[0]}`, async () => {
        // Given / When
        const output = await runPty(args, { TERM: "dumb" });
        // Then
        expect([...output.matchAll(chromaticSgr)], output).toHaveLength(0);
        expect(output).not.toMatch(rewind);
        if (args[0] === "host-plain") expect(output).toContain(toolText);
      }, 20_000);
    }
  });

  describe("piped color selection", () => {
    // `root` has no Landofile, so a lone --help takes the cold path; the app dispatches it.
    test.each([
      ["cold", ["--help"], { FORCE_COLOR: "1" }, true],
      ["cold", ["--help"], { LANDO_COLOR: "always", NO_COLOR: "1" }, true],
      ["cold", ["--help"], { FORCE_COLOR: "1", NO_COLOR: "1" }, false],
      ["app", ["--help"], { FORCE_COLOR: "1" }, true],
      ["app", ["--color=always", "--help"], { NO_COLOR: "1" }, true],
      ["app", ["--color=never", "--help"], { FORCE_COLOR: "1" }, false],
      ["app", ["--help"], {}, false],
    ] as const)(
      "styles %s piped %j under %j: %p",
      async (where, args, overrides, colored) => {
        // Given / When
        const result = await runCaptured([binary, ...args], where === "cold" ? root : app, {
          ...env,
          ...overrides,
        });
        // Then
        expect(result.exitCode, result.stderr).toBe(0);
        expect([...result.stdout.matchAll(chromaticSgr)].length > 0, result.stdout).toBe(colored);
      },
      20_000,
    );

    test.each([
      [["--color=always"], {}, true],
      [[], { FORCE_COLOR: "1" }, true],
      [["--color=never"], { FORCE_COLOR: "1" }, false],
    ] as const)(
      "dims piped failure details for %j under %j: %p",
      async (flags, overrides, dimmed) => {
        // Given / When
        const result = await runCaptured([binary, ...flags, "absolutely-no-such-command"], app, {
          ...env,
          ...overrides,
        });
        // Then
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("UnknownCommandError");
        expect(result.stderr.includes("\x1b[2mcode: UnknownCommandError")).toBe(dimmed);
      },
      20_000,
    );

    test.each([["--help"], ["version"]])(
      "rejects an unsupported LANDO_COLOR on the cold %s path",
      async (arg) => {
        // Given / When
        const result = await runCaptured([binary, arg], root, { ...env, LANDO_COLOR: "sometimes" });
        // Then
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("ColorSelectionError");
      },
      20_000,
    );

    test("keeps forced-color machine output ANSI-free", async () => {
      // Given / When
      const result = await runCaptured([binary, "--color=always", "version", "--format=json"], app, env);
      // Then
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("\x1b[");
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, command: "meta:version" });
    }, 20_000);
  });

  test("ends JSON validation-failure frames with exactly one failed result", async () => {
    // Given / When: invalid --since is rejected before any provider is resolved.
    const result = await runCaptured([binary, "logs", "--since=invalid", "--format=json"], app, env);
    // Then: decode every line, not just the final envelope.
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toBe("");
    const frames = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => Schema.decodeUnknownSync(StreamFrame)(JSON.parse(line)));
    const events = frames.filter((frame) => frame._tag === "event");
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((frame) => frame.event)).toContain("cli-app:logs-init");
    for (const frame of events) {
      expect(frame.event).not.toMatch(/^(?:pre-bootstrap-|post-bootstrap|ready$)/);
    }
    expect(frames.filter((frame) => frame._tag === "result")).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject({
      _tag: "result",
      envelope: { ok: false, error: { _tag: "ToolingExecError" } },
    });
  }, 35_000);

  for (const args of [["--version"], ["version", "--format=json"]]) {
    test.skipIf(windows)(
      `hands a shared pipe back blocking after ${args.join(" ")} (#1466)`,
      async () => {
        // Given / When: the native binary writes to a pipe the test keeps open.
        await withFifoChild([binary, ...args], { cwd: app, env }, async (child) => {
          // Then: it succeeds, and the helper checks O_NONBLOCK on the shared description.
          expect(await child.exited).toBe(0);
        });
      },
      20_000,
    );
  }
});
