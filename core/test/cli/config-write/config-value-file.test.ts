import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RendererIO, createBufferedRendererIO } from "@lando/renderer/io";
import { Effect, Result } from "effect";
import { resolveConfigSetValue } from "../../../src/cli/commands/config-value-file.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";

const CAP = 1_048_576;
const posix = process.platform !== "win32";
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-value-file-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const resolveValue = (
  { value, valueFile }: { value?: string; valueFile?: string },
  io: RendererIO = createBufferedRendererIO({ stdin: "" }),
  selection: { subcommand: string; key?: string; path?: string } = { subcommand: "set", key: "name" },
) =>
  Effect.runPromise(
    resolveConfigSetValue(
      { value },
      {
        command: "app:config:set",
        label: "app:config",
        valueFile,
        ...selection,
      },
    ).pipe(
      Effect.provideService(CliInvocation, { cwd: dir, env: {}, io, setExitCode: () => {} }),
      Effect.result,
    ),
  );

const expectInputError = (result: unknown, reason: string, field = "value-file") =>
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandInputValidationError", field, reason },
  });

const expectTerminalRefusal = (result: unknown) =>
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
  });

describe("resolveConfigSetValue", () => {
  test.each([
    [
      "relative",
      "name: nightly\nevery: 0 2 * * *\nrun: echo nightly\n",
      "name: nightly\nevery: 0 2 * * *\nrun: echo nightly",
    ],
    ["blank last line", "line\n\n", "line\n"],
    ["CRLF", "line\r\n", "line"],
    ["CR", "line\r", "line"],
    ["space and tab", " \t\n", " \t"],
    ["second terminator", "\n\n", "\n"],
    ["second BOM", "\uFEFF\uFEFF\r\n", "\uFEFF"],
    ["one BOM", "\uFEFFfalse\n", "false"],
    ["two BOMs", "\uFEFF\uFEFFfalse\n", "\uFEFFfalse"],
  ])("resolves %s file input relative to the invocation cwd", async (_kind, text, value) => {
    await writeFile(join(dir, "value.txt"), text);
    expect(await resolveValue({ valueFile: "value.txt" })).toMatchObject({
      _tag: "Success",
      success: { value, redactValue: true },
    });
  });

  test.each(["", "\n", "\r", "\r\n", "\uFEFF", "\uFEFF\r\n"])(
    "refuses file input %j that is empty after framing",
    async (text) => {
      await writeFile(join(dir, "value.txt"), text);
      expectInputError(await resolveValue({ valueFile: "value.txt" }), "empty-content");
    },
  );

  test("reads injected stdin when the path is -", async () => {
    const result = await resolveValue(
      { valueFile: "-" },
      createBufferedRendererIO({ stdin: "name: nightly\nrun: echo nightly\n" }),
    );
    expect(result).toMatchObject({
      _tag: "Success",
      success: { value: "name: nightly\nrun: echo nightly", redactValue: true },
    });
  });

  test("refuses a terminal stdin instead of hanging", async () => {
    const result = await resolveValue({ valueFile: "-" }, createBufferedRendererIO({ stdinIsTTY: true }));
    expectTerminalRefusal(result);
    if (Result.isFailure(result)) expect(result.failure.remediation).toContain("--value-file -");
  });

  test("buffered IO without stdin inherits the host terminal refusal", async () => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      expectTerminalRefusal(await resolveValue({ valueFile: "-" }, createBufferedRendererIO()));
    } finally {
      process.stdin.isTTY = original;
    }
  });

  test.skipIf(!posix)("stdin aliases read injected input or refuse a terminal", async () => {
    await symlink("/dev/stdin", join(dir, "stdin-link"));
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
          import { existsSync } from "node:fs";
          import { createBufferedRendererIO } from "@lando/renderer/io";
          import { Effect } from "effect";
          import { resolveConfigSetValue } from "./core/src/cli/commands/config-value-file.ts";
          import { CliInvocation } from "./core/src/runtime/invocation-context.ts";
          const cwd = process.argv.at(-1);
          const read = (valueFile, io) => Effect.runPromise(resolveConfigSetValue(
            {},
            { command: "app:config:set", label: "app:config", subcommand: "set", key: "name", valueFile },
          ).pipe(Effect.provideService(CliInvocation, { cwd, env: {}, io, setExitCode: () => {} }), Effect.result));
          const aliases = [
            "/dev/stdin",
            "/dev/./stdin",
            "//dev/stdin",
            "/dev/fd/0",
            "/proc/self/fd/0",
            "/proc/thread-self/fd/0",
          ].filter((alias) => existsSync(alias));
          const outcomes = [await read("stdin-link", createBufferedRendererIO({ stdinIsTTY: true }))];
          for (const alias of [...aliases, "stdin-link"]) {
            outcomes.push([alias, await read(alias, createBufferedRendererIO({ stdin: "via " + alias + "\\n" }))]);
          }
          console.log(JSON.stringify(outcomes));
        `,
        dir,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "inherit", signal: AbortSignal.timeout(5_000) },
    );
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const [terminal, ...aliases]: readonly [unknown, ...(readonly [string, unknown])[]] = JSON.parse(stdout);
    expectTerminalRefusal(terminal);
    expect(aliases.map(([alias]) => alias)).toEqual(expect.arrayContaining(["/dev/stdin", "stdin-link"]));
    for (const [alias, result] of aliases) {
      expect(result, alias).toMatchObject({ _tag: "Success", success: { value: `via ${alias}` } });
    }
  });

  test.skipIf(!existsSync("/dev/zero"))("an endless device is refused at the cap", async () => {
    expectInputError(await resolveValue({ valueFile: "/dev/zero" }), "too-large");
  });

  test.each([
    ["missing key", { subcommand: "set" }, undefined, "required", "key"],
    ["empty key", { subcommand: "set", key: "", path: "name" }, undefined, "required", "key"],
    ["non-set", { subcommand: "get", key: "name" }, undefined, "unsupported", "value-file"],
    ["conflict", { subcommand: "set", key: "name" }, "other", "conflict", "value-file"],
  ] as const)("refuses %s without consuming stdin", async (_name, selection, value, reason, field) => {
    const io = createBufferedRendererIO({ stdin: "kept\n" });
    const result = await resolveValue(
      { valueFile: "-", ...(value === undefined ? {} : { value }) },
      io,
      selection,
    );
    expectInputError(result, reason, field);
    expect(await new Response(io.stdin).text()).toBe("kept\n");
  });

  test("refuses a missing key before checking the file", async () => {
    const result = await resolveValue({ valueFile: "missing.yml" }, undefined, { subcommand: "set" });
    expectInputError(result, "required", "key");
  });

  test.each(["a..b", "services.web.schedule[+].name"])(
    "refuses malformed selector %s without consuming stdin",
    async (key) => {
      const io = createBufferedRendererIO({ stdin: "kept\n" });
      const result = await resolveValue({ valueFile: "-" }, io, { subcommand: "set", key });
      expect(await new Response(io.stdin).text()).toBe("kept\n");
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "LandofileWriteValidationError", path: key },
      });
      if (Result.isFailure(result)) expect(result.failure.remediation?.trim()).toBeTruthy();
    },
  );

  test("refuses a malformed --path before checking the value file", async () => {
    const result = await resolveValue({ valueFile: "missing.yml" }, undefined, {
      subcommand: "set",
      path: "a..b",
    });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandofileWriteValidationError", path: "a..b" },
    });
  });

  test.each(["name", "services.web.schedule[+]"])("the --path selector accepts %s", async (path) => {
    const result = await resolveValue({ valueFile: "-" }, createBufferedRendererIO({ stdin: "x\n" }), {
      subcommand: "set",
      path,
    });
    expect(Result.isSuccess(result) && result.success.value).toBe("x");
  });

  test.each([
    ["empty path", { valueFile: "" }, "empty"],
    ["neither source", {}, "required"],
    ["missing file", { valueFile: "missing.yml" }, "missing"],
    ["directory", { valueFile: "." }, "directory"],
  ] as const)("refuses %s distinctly", async (_name, options, reason) => {
    const result = await resolveValue(options);
    expectInputError(result, reason);
    if (Result.isFailure(result)) expect(result.failure.remediation).toBeTruthy();
  });

  test.skipIf(!posix)("an unreadable path is refused as unreadable", async () => {
    await symlink("loop", join(dir, "loop"));
    expectInputError(await resolveValue({ valueFile: "loop" }), "unreadable");
  });

  test.each(["\n", "\r\n"])("the cap applies after one BOM and one %j terminator", async (lineEnd) => {
    const atCap = "x".repeat(CAP);
    const text = lineEnd === "\n" ? `${atCap}${lineEnd}` : `\uFEFF${atCap}${lineEnd}`;
    await writeFile(join(dir, "at-cap.txt"), text);
    const file = await resolveValue({ valueFile: "at-cap.txt" });
    const stdin = await resolveValue({ valueFile: "-" }, createBufferedRendererIO({ stdin: text }));
    expect(Result.isSuccess(file) && file.success.value).toBe(atCap);
    expect(Result.isSuccess(stdin) && stdin.success.value).toBe(atCap);
  });

  test.each(["", "\n"])("rejects content past the cap with ending %j", async (lineEnd) => {
    const text = `${"x".repeat(CAP + 1)}${lineEnd}`;
    await writeFile(join(dir, "big.txt"), text);
    expectInputError(await resolveValue({ valueFile: "big.txt" }), "too-large");
    expectInputError(
      await resolveValue({ valueFile: "-" }, createBufferedRendererIO({ stdin: text })),
      "too-large",
    );
  });

  test.each([
    [new Uint8Array([0xff, 0xfe, 0x61]), "invalid-utf8"],
    [new TextEncoder().encode("a\0b"), "nul-byte"],
  ] as const)("refuses malformed bytes as %s", async (bytes, reason) => {
    await writeFile(join(dir, "bad.bin"), bytes);
    expectInputError(await resolveValue({ valueFile: "bad.bin" }), reason);
    expectInputError(
      await resolveValue({ valueFile: "-" }, createBufferedRendererIO({ stdin: bytes })),
      reason,
    );
  });

  test.each(["false", ""])("positional value %j passes through untouched", async (value) => {
    const result = await resolveValue({ value });
    expect(result).toMatchObject({ _tag: "Success", success: { value } });
    if (Result.isSuccess(result)) expect(result.success).not.toHaveProperty("redactValue");
  });
});
