import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect, Result } from "effect";
import {
  CONFIG_VALUE_FILE_MAX_BYTES,
  resolveConfigSetValue,
} from "../../../src/cli/commands/config-value-file.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-value-file-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const resolve = (
  options: { value?: string; valueFile?: string },
  io: ReturnType<typeof createBufferedRendererIO> = createBufferedRendererIO({ stdin: "" }),
  subcommand = "set",
  keyInput: { key?: string; path?: string } = { key: "name" },
) =>
  Effect.runPromise(
    resolveConfigSetValue(options, {
      command: "app:config:set",
      label: "app:config",
      subcommand,
      ...keyInput,
    }).pipe(
      Effect.provideService(CliInvocation, {
        cwd: dir,
        env: {},
        io,
        setExitCode: () => undefined,
      }),
      Effect.result,
    ),
  );

const posix = process.platform !== "win32";

describe("resolveConfigSetValue", () => {
  test("reads a relative file against the invocation cwd and drops one trailing newline", async () => {
    await writeFile(join(dir, "value.yml"), "name: nightly\nevery: 0 2 * * *\nrun: echo nightly\n");
    const result = await resolve({ valueFile: "value.yml" });
    expect(result).toMatchObject({
      _tag: "Success",
      success: { value: "name: nightly\nevery: 0 2 * * *\nrun: echo nightly", redactValue: true },
    });
  });

  test("keeps an intentional trailing newline from a blank last line", async () => {
    await writeFile(join(dir, "value.txt"), "line\n\n");
    const result = await resolve({ valueFile: "value.txt" });
    expect(Result.isSuccess(result) && result.success.value).toBe("line\n");
  });

  test.each([
    ["crlf.txt", "line\r\n", "line"],
    ["cr.txt", "line\r", "line"],
    ["empty.txt", "", ""],
    ["terminator.txt", "\r\n", ""],
    ["bom-only.txt", "\uFEFF", ""],
  ])("drops one trailing terminator and framing from %s", async (name, content, expected) => {
    await writeFile(join(dir, name), content);
    const result = await resolve({ valueFile: name });
    expect(Result.isSuccess(result) && result.success.value).toBe(expected);
  });

  test("reads stdin when the path is -", async () => {
    const result = await resolve(
      { valueFile: "-" },
      createBufferedRendererIO({ stdin: "name: nightly\nrun: echo nightly\n" }),
    );
    expect(Result.isSuccess(result) && result.success.value).toBe("name: nightly\nrun: echo nightly");
  });

  test("refuses a terminal stdin instead of hanging", async () => {
    const result = await resolve({ valueFile: "-" }, createBufferedRendererIO({ stdinIsTTY: true }));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
    });
    if (Result.isFailure(result)) expect(result.failure.message).toContain("its value");
  });

  test("buffered IO without stdin inherits the host terminal refusal", async () => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await resolve({ valueFile: "-" }, createBufferedRendererIO());
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
      });
    } finally {
      process.stdin.isTTY = original;
    }
  });

  test.skipIf(!posix)("paths naming stdin itself read stdin, however spelled", async () => {
    const aliases = [
      "/dev/stdin",
      "/dev/./stdin",
      "//dev/stdin",
      "/dev/fd/0",
      "/proc/self/fd/0",
      "/proc/thread-self/fd/0",
    ];
    const present = aliases.filter((alias) => existsSync(alias));
    expect(present.length).toBeGreaterThan(0);
    for (const alias of present) {
      const result = await resolve(
        { valueFile: alias },
        createBufferedRendererIO({ stdin: `via ${alias}\n` }),
      );
      expect(Result.isSuccess(result) && result.success.value, alias).toBe(`via ${alias}`);
    }
    await symlink("/dev/stdin", join(dir, "stdin-link"));
    const linked = await resolve(
      { valueFile: "stdin-link" },
      createBufferedRendererIO({ stdin: "via symlink\n" }),
    );
    expect(Result.isSuccess(linked) && linked.success.value).toBe("via symlink");
  });

  test.skipIf(!posix)("a stdin alias refuses a terminal stdin", async () => {
    await symlink("/dev/stdin", join(dir, "stdin-link"));
    const result = await resolve({ valueFile: "stdin-link" }, createBufferedRendererIO({ stdinIsTTY: true }));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
    });
  });

  test.skipIf(!posix)("reads a FIFO bounded, waiting for a delayed writer", async () => {
    const fifo = join(dir, "value.fifo");
    execFileSync("mkfifo", [fifo]);
    const pending = resolve({ valueFile: "value.fifo" });
    setTimeout(() => {
      void writeFile(fifo, "fifo-value\n");
    }, 50);
    const result = await pending;
    expect(Result.isSuccess(result) && result.success.value).toBe("fifo-value");
  });

  test.skipIf(!existsSync("/dev/zero"))(
    "an endless device is refused at the cap, not read forever",
    async () => {
      const result = await resolve({ valueFile: "/dev/zero" });
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "too-large" },
      });
    },
  );

  test("a missing key is refused before stdin or the file is consumed", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("kept\n"));
        controller.close();
      },
    });
    const io = { ...createBufferedRendererIO(), stdin: stream, stdinIsTTY: false };
    const result = await resolve({ valueFile: "-" }, io, "set", {});
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "key", reason: "required" },
    });
    // The input is still there for whoever reads it next.
    expect(await new Response(stream).text()).toBe("kept\n");
    const fromFile = await resolve({ valueFile: "missing.yml" }, createBufferedRendererIO(), "set", {});
    expect(fromFile).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "key", reason: "required" },
    });
    // The --path selector names the key just as the positional does.
    const viaPath = await resolve({ valueFile: "-" }, createBufferedRendererIO({ stdin: "x\n" }), "set", {
      path: "name",
    });
    expect(Result.isSuccess(viaPath) && viaPath.success.value).toBe("x");
  });

  test("an empty --value-file path is refused by name", async () => {
    const result = await resolve({ valueFile: "" });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "empty" },
    });
    if (Result.isFailure(result)) expect(result.failure.message).toContain("non-empty");
  });

  test("refuses both a value argument and --value-file", async () => {
    const result = await resolve({ value: "x", valueFile: "-" });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "conflict" },
    });
  });

  test("refuses neither a value argument nor --value-file on set", async () => {
    const result = await resolve({});
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "required" },
    });
    if (Result.isFailure(result)) expect(result.failure.remediation).toContain("--value-file");
  });

  test("refuses --value-file on a non-set subcommand without reading it", async () => {
    const result = await resolve({ valueFile: "-" }, createBufferedRendererIO({ stdin: "x" }), "get");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", reason: "unsupported" },
    });
  });

  test("a missing file fails by name without echoing content", async () => {
    const result = await resolve({ valueFile: "missing.yml" });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "missing" },
    });
    if (Result.isFailure(result)) expect(result.failure.message).toContain("does not exist");
  });

  test("a directory is refused", async () => {
    const result = await resolve({ valueFile: "." });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "directory" },
    });
    if (Result.isFailure(result)) expect(result.failure.message).toContain("is a directory");
  });

  test.skipIf(!posix)("an unreadable path is refused as unreadable", async () => {
    await symlink("loop", join(dir, "loop"));
    const result = await resolve({ valueFile: "loop" });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "unreadable" },
    });
  });

  test("the cap applies after the byte-order mark and one terminator are dropped", async () => {
    const atCap = "x".repeat(CONFIG_VALUE_FILE_MAX_BYTES);
    await writeFile(join(dir, "at-cap.txt"), `${atCap}\n`);
    const fromFile = await resolve({ valueFile: "at-cap.txt" });
    expect(Result.isSuccess(fromFile) && fromFile.success.value).toBe(atCap);
    await writeFile(join(dir, "framed.txt"), `\uFEFF${atCap}\r\n`);
    const framed = await resolve({ valueFile: "framed.txt" });
    expect(Result.isSuccess(framed) && framed.success.value).toBe(atCap);
    const fromStdin = await resolve({ valueFile: "-" }, createBufferedRendererIO({ stdin: `${atCap}\n` }));
    expect(Result.isSuccess(fromStdin) && fromStdin.success.value).toBe(atCap);
  });

  test("content past the size cap is refused from file and stdin", async () => {
    await writeFile(join(dir, "big.txt"), "x".repeat(CONFIG_VALUE_FILE_MAX_BYTES + 1));
    const fromFile = await resolve({ valueFile: "big.txt" });
    expect(fromFile).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "too-large" },
    });
    await writeFile(join(dir, "big-terminated.txt"), `${"x".repeat(CONFIG_VALUE_FILE_MAX_BYTES + 1)}\n`);
    const terminated = await resolve({ valueFile: "big-terminated.txt" });
    expect(terminated).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", reason: "too-large" },
    });
    const fromStdin = await resolve(
      { valueFile: "-" },
      createBufferedRendererIO({ stdin: "x".repeat(CONFIG_VALUE_FILE_MAX_BYTES + 1) }),
    );
    expect(fromStdin).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "too-large" },
    });
  });

  test("invalid UTF-8 and NUL bytes are refused with distinct reasons", async () => {
    await writeFile(join(dir, "bad.bin"), new Uint8Array([0xff, 0xfe, 0x61]));
    const invalid = await resolve({ valueFile: "bad.bin" });
    expect(invalid).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "invalid-utf8" },
    });
    await writeFile(join(dir, "nul.txt"), "a\0b");
    const nul = await resolve({ valueFile: "nul.txt" });
    expect(nul).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "nul-byte" },
    });
  });

  test("a byte-order mark is not content, a second one is", async () => {
    await writeFile(join(dir, "bom.txt"), "\uFEFFfalse\n");
    const result = await resolve({ valueFile: "bom.txt" });
    expect(Result.isSuccess(result) && result.success.value).toBe("false");
    await writeFile(join(dir, "double-bom.txt"), "\uFEFF\uFEFFfalse\n");
    const doubled = await resolve({ valueFile: "double-bom.txt" });
    expect(Result.isSuccess(doubled) && doubled.success.value).toBe("\uFEFFfalse");
  });

  test("a positional value passes through untouched", async () => {
    const result = await resolve({ value: "false" });
    expect(result).toMatchObject({ _tag: "Success", success: { value: "false" } });
    if (Result.isSuccess(result)) expect(result.success.redactValue).toBeUndefined();
  });
});
