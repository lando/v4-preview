import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBufferedRendererIO,
  createStdioRendererIO,
  isHostStdinStream,
  isStdioRendererIO,
} from "@lando/renderer/io";
import { Cause, Effect, Exit, Fiber, Result } from "effect";
import { resolveBuiltInCommand } from "../../../src/cli/built-in-command-registry.ts";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import {
  CONFIG_VALUE_FILE_MAX_BYTES,
  type HostStdinSource,
  type ValueFileSource,
  configStdinCaptureTarget,
  hostStdinSource,
  readBoundedStream,
  readFileValue,
  readStdinConfigValue,
  releaseConsumedHostStdin,
  resolveConfigSetValue,
  startConfigStdinCapture,
} from "../../../src/cli/commands/config-value-file.ts";
import { CliInvocation, processInvocationContext } from "../../../src/runtime/invocation-context.ts";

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

/** A fake host stdin descriptor: queued chunks, then EOF, with read accounting. */
class FakeHostStdin implements HostStdinSource {
  isTTY = false;
  reads = 0;
  private readonly chunks: Array<Uint8Array | Error>;
  constructor(chunks: ReadonlyArray<string | Uint8Array | Error> = []) {
    this.chunks = chunks.map((chunk) =>
      typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
    );
  }
  read(buffer: Buffer, offset: number, length: number): Promise<number> {
    this.reads += 1;
    const chunk = this.chunks.shift();
    if (chunk === undefined) return Promise.resolve(0);
    if (chunk instanceof Error) return Promise.reject(chunk);
    const count = Math.min(chunk.byteLength, length);
    buffer.set(chunk.subarray(0, count), offset);
    if (count < chunk.byteLength) this.chunks.unshift(chunk.subarray(count));
    return Promise.resolve(count);
  }
}

const readStdin = (io: Parameters<typeof readStdinConfigValue>[2], host: HostStdinSource) =>
  Effect.runPromise(Effect.result(readStdinConfigValue("app:config:set", "app:config", io, host)));

describe("readStdinConfigValue host selection", () => {
  test("the compiled CLI invocation IO is stdio IO, and context spreads preserve it", () => {
    // The seam the real child runs through: processInvocationContext builds
    // the IO, runCli spreads the context around it, and the renderer
    // boundary provides that context as CliInvocation. The exact IO object
    // must survive, classified, so host stdin is never read as injected.
    const context = { ...processInvocationContext(), env: {} };
    expect(isStdioRendererIO(context.io)).toBe(true);
  });

  test("stdio IO reads the host descriptor, not its Bun.stdin stream", async () => {
    // Both stream surfaces over stdin hung on a Windows pipe in the guide
    // scenario; the descriptor read must win, without claiming the stream.
    const io = createStdioRendererIO();
    const host = new FakeHostStdin(["from-host\n"]);
    const result = await readStdin(io, host);
    expect(Result.isSuccess(result) && result.success).toBe("from-host");
    expect(host.reads).toBeGreaterThan(0);
  });

  test("a spread stdio IO still reads the host descriptor", async () => {
    // A spread loses the stdio registration but keeps the host stream
    // reference; identity of that stream must still select the descriptor,
    // so classification never decides whether stdin hangs.
    const io = { ...createStdioRendererIO() };
    expect(isStdioRendererIO(io)).toBe(false);
    expect(isHostStdinStream(io.stdin)).toBe(true);
    const result = await readStdin(io, new FakeHostStdin(["spread\n"]));
    expect(Result.isSuccess(result) && result.success).toBe("spread");
  });

  test("buffered IO without stdin inherits the host stdin", async () => {
    const result = await readStdin(createBufferedRendererIO(), new FakeHostStdin(["inherited\n"]));
    expect(Result.isSuccess(result) && result.success).toBe("inherited");
  });

  test("chunked descriptor reads assemble until EOF", async () => {
    const host = new FakeHostStdin(["name: week", "ly\nevery: 0 3 * * 0\n"]);
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(Result.isSuccess(result) && result.success).toBe("name: weekly\nevery: 0 3 * * 0");
  });

  test("an injected stdin stream wins and the host is never read", async () => {
    const host = new FakeHostStdin(["host\n"]);
    const result = await readStdin(createBufferedRendererIO({ stdin: "custom\n" }), host);
    expect(Result.isSuccess(result) && result.success).toBe("custom");
    expect(host.reads).toBe(0);
  });

  test("a terminal host stdin is refused before any read", async () => {
    const host = new FakeHostStdin(["never\n"]);
    host.isTTY = true;
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
    });
    expect(host.reads).toBe(0);
  });

  test("host stdin past the cap is refused", async () => {
    const host = new FakeHostStdin([new Uint8Array(CONFIG_VALUE_FILE_MAX_BYTES + 100).fill(0x78)]);
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "too-large" },
    });
  });

  test("a host stdin read error is unreadable, not a hang", async () => {
    const host = new FakeHostStdin([new Error("pipe broke")]);
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "unreadable" },
    });
  });

  test("interrupting an injected stream mid-read fails instead of returning the partial value", async () => {
    // Cancel resolves the pending read as done; that must not be mistaken
    // for EOF, or `set` would write the truncated value.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
    });
    const io = { ...createBufferedRendererIO(), stdin: stream, stdinIsTTY: false };
    const fiber = Effect.runFork(
      readStdinConfigValue("app:config:set", "app:config", io, new FakeHostStdin()),
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    // Directly, so the assertion does not rely on Effect discarding a late
    // success: aborting mid-stream rejects, never resolves the partial value.
    const controller = new AbortController();
    const direct = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("partial"));
      },
    });
    const pending = readBoundedStream(direct, "app:config:set", controller.signal);
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    controller.abort(new Error("interrupted"));
    await expect(pending).rejects.toThrow("interrupted");
  });

  test("the Windows host source reads descriptor 0 asynchronously, like every platform", async () => {
    // The synchronous descriptor read hung the Windows guide scenario even
    // with early capture and the pipe held open, falsifying it as a reader
    // for a Windows named pipe in Bun. Windows must take the same async
    // descriptor read as POSIX, with no platform branch to drift back.
    for (const platform of ["win32", "linux"] as const) {
      const chunks = [new TextEncoder().encode("async\n")];
      let asyncReads = 0;
      const asyncRead = (buffer: Buffer, offset: number, length: number): Promise<number> => {
        asyncReads += 1;
        const chunk = chunks.shift();
        if (chunk === undefined) return Promise.resolve(0);
        const count = Math.min(chunk.byteLength, length);
        buffer.set(chunk.subarray(0, count), offset);
        return Promise.resolve(count);
      };
      const result = await readStdin(createBufferedRendererIO(), hostStdinSource(platform, asyncRead));
      expect(Result.isSuccess(result) && result.success, platform).toBe("async");
      expect(asyncReads, platform).toBe(2);
    }
  });

  test("interrupting settles even while a descriptor read is in flight", async () => {
    const host: HostStdinSource = {
      isTTY: false,
      read: () => new Promise<number>(() => undefined),
    };
    const fiber = Effect.runFork(
      readStdinConfigValue("app:config:set", "app:config", createBufferedRendererIO(), host),
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });

  test("the host stdin handle is released once the value is read to EOF", async () => {
    // After EOF nothing downstream may wait on, or be held open by, the
    // consumed pipe (the Windows post-resolve hang, PR #4295): the reader
    // releases the host handle before returning the value.
    let releases = 0;
    const host: HostStdinSource = {
      isTTY: false,
      read: (buffer, offset) => {
        if (offset > 0) return Promise.resolve(0);
        buffer.write("value\n", offset);
        return Promise.resolve(6);
      },
      release: () => {
        releases += 1;
      },
    };
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(Result.isSuccess(result) && result.success).toBe("value");
    expect(releases).toBe(1);
  });

  test("the host stdin handle is not released when the read fails", async () => {
    let releases = 0;
    const host: HostStdinSource = {
      isTTY: false,
      read: () => Promise.reject(new Error("boom")),
      release: () => {
        releases += 1;
      },
    };
    const result = await readStdin(createBufferedRendererIO(), host);
    expect(Result.isFailure(result)).toBe(true);
    expect(releases).toBe(0);
  });

  test("releasing replaces descriptor 0 with the null device", () => {
    // Pausing alone left the consumed pipe inheritable by the write
    // mutation's Windows ACL worker spawn (PR #4295), so the release closes
    // descriptor 0 and immediately reopens the null device onto it.
    for (const [platform, nullDevice] of [
      ["win32", "NUL"],
      ["linux", "/dev/null"],
    ] as const) {
      const calls: string[] = [];
      releaseConsumedHostStdin(platform, {
        pause: () => calls.push("pause"),
        unref: () => calls.push("unref"),
        closeDescriptor: (fd) => calls.push(`close:${fd}`),
        openNullDevice: (path) => {
          calls.push(`open:${path}`);
          return 0;
        },
        replaceStandardInput: () => {
          calls.push("replace-stdhandle");
          return true;
        },
      });
      // Windows also replaces the Win32 standard input handle: closing the
      // CRT descriptor alone left it naming the spent pipe for the write
      // mutation's ACL worker spawn to inherit (PR #4295).
      expect(calls, platform).toEqual(
        platform === "win32"
          ? ["pause", "unref", "replace-stdhandle", "close:0", `open:${nullDevice}`]
          : ["pause", "unref", "close:0", `open:${nullDevice}`],
      );
    }
  });

  test("releasing never throws and never leaks a misplaced descriptor", () => {
    const calls: string[] = [];
    // A reopen that lands elsewhere is closed again, not leaked.
    releaseConsumedHostStdin("linux", {
      pause: () => undefined,
      unref: () => undefined,
      closeDescriptor: (fd) => calls.push(`close:${fd}`),
      openNullDevice: () => 7,
      replaceStandardInput: () => true,
    });
    expect(calls).toEqual(["close:0", "close:7"]);
    // A failed close means no reopen is attempted over a live descriptor.
    let opens = 0;
    releaseConsumedHostStdin("linux", {
      pause: () => {
        throw new Error("pause failed");
      },
      unref: () => undefined,
      closeDescriptor: () => {
        throw new Error("close failed");
      },
      openNullDevice: () => {
        opens += 1;
        return 0;
      },
      replaceStandardInput: () => true,
    });
    expect(opens).toBe(0);
    // A failed reopen after a successful close is swallowed: the value is
    // already read and the command must not fail for its release.
    releaseConsumedHostStdin("win32", {
      pause: () => undefined,
      unref: () => undefined,
      closeDescriptor: () => undefined,
      openNullDevice: () => {
        throw new Error("open failed");
      },
      replaceStandardInput: () => {
        throw new Error("replace failed");
      },
    });
  });
});

describe("early stdin capture selection", () => {
  const input = (args: Record<string, unknown>, flags: Record<string, unknown> = { "value-file": "-" }) => ({
    args,
    flags,
  });

  test("every config set surface captures a - value with a named key", () => {
    expect(configStdinCaptureTarget("app:config:set", input({ key: "name" }))).toEqual({
      command: "app:config:set",
      label: "app:config",
    });
    expect(configStdinCaptureTarget("app:config", input({ subcommand: "set", key: "name" }))).toEqual({
      command: "app:config",
      label: "app:config",
    });
    expect(configStdinCaptureTarget("meta:config", input({ subcommand: "set", key: "name" }))).toEqual({
      command: "meta:config",
      label: "config",
    });
    expect(
      configStdinCaptureTarget(
        "meta:global:config",
        input({ subcommand: "set" }, { "value-file": "-", path: "name" }),
      ),
    ).toEqual({ command: "meta:global:config", label: "global:config" });
    expect(configStdinCaptureTarget("meta:global:config:set", input({ key: "name" }))).toEqual({
      command: "meta:global:config:set",
      label: "global:config",
    });
  });

  test("the guide scenario argv parses to a capture target under its entry id", () => {
    // The exact set-value-file-stdin shape: quoted indexed key, --type
    // yaml, --value-file -, --format=json. Capture selection must fire for
    // the dispatcher's own parse of it, under the entry id the dispatcher
    // passes, or the early read never starts and only the late read runs.
    const entry = resolveBuiltInCommand("app:config:set");
    expect(entry?.id).toBe("app:config:set");
    if (entry === undefined) throw new Error("expected the app:config:set entry");
    const parsed = compiledCommandInputFromArgv(entry.id, [
      "services.web.schedule[0]",
      "--type",
      "yaml",
      "--value-file",
      "-",
      "--format=json",
    ]);
    expect(parsed.args).toEqual({ key: "services.web.schedule[0]" });
    expect(parsed.flags).toMatchObject({ type: "yaml", "value-file": "-", format: "json" });
    expect(configStdinCaptureTarget(entry.id, parsed)).toEqual({
      command: "app:config:set",
      label: "app:config",
    });
  });

  test("invocations refused before reading capture nothing", () => {
    // Not a config set surface, or not the set subcommand.
    expect(configStdinCaptureTarget("app:start", input({ key: "name" }))).toBeUndefined();
    expect(configStdinCaptureTarget("app:config", input({ subcommand: "get", key: "name" }))).toBeUndefined();
    expect(configStdinCaptureTarget("app:config", input({ key: "name" }))).toBeUndefined();
    // A file path, an empty path, and no flag keep the late classified read.
    expect(
      configStdinCaptureTarget("app:config:set", input({ key: "name" }, { "value-file": "value.yml" })),
    ).toBeUndefined();
    expect(configStdinCaptureTarget("app:config:set", input({ key: "name" }, {}))).toBeUndefined();
    // Both a value and --value-file: the conflict refusal must not consume.
    expect(configStdinCaptureTarget("app:config:set", input({ key: "name", value: "x" }))).toBeUndefined();
    // No key named (or an empty key shadowing --path): key-first refusal.
    expect(configStdinCaptureTarget("app:config:set", input({}))).toBeUndefined();
    expect(
      configStdinCaptureTarget("app:config:set", input({ key: "" }, { "value-file": "-", path: "name" })),
    ).toBeUndefined();
    // An unknown --type is refused without consuming; a known one captures.
    expect(
      configStdinCaptureTarget(
        "app:config:set",
        input({ key: "name" }, { "value-file": "-", type: "bogus" }),
      ),
    ).toBeUndefined();
    expect(
      configStdinCaptureTarget("app:config:set", input({ key: "name" }, { "value-file": "-", type: "yaml" })),
    ).toBeDefined();
  });

  test("capture starts the host read immediately and resolution awaits it", async () => {
    const host = new FakeHostStdin(["captured\n"]);
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createStdioRendererIO(),
      undefined,
      host,
    );
    if (captured === undefined) throw new Error("expected a captured read");
    // The read is already running before any bootstrap or resolution.
    expect(host.reads).toBeGreaterThan(0);
    const result = await Effect.runPromise(
      resolveConfigSetValue(
        { valueFile: "-" },
        { command: "app:config:set", label: "app:config", subcommand: "set", key: "name" },
      ).pipe(
        Effect.provideService(CliInvocation, {
          cwd: dir,
          env: {},
          io: createBufferedRendererIO({ stdin: "late\n" }),
          configStdinValue: captured.value,
          setExitCode: () => undefined,
        }),
        Effect.result,
      ),
    );
    expect(Result.isSuccess(result) && result.success.value).toBe("captured");
  });

  test("injected IO never captures; its stream stays for the late read", async () => {
    const host = new FakeHostStdin(["host\n"]);
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createBufferedRendererIO({ stdin: "custom\n" }),
      undefined,
      host,
    );
    expect(captured).toBeUndefined();
    expect(host.reads).toBe(0);
  });

  test("a captured terminal refusal replays with the command taxonomy", async () => {
    const host = new FakeHostStdin(["never\n"]);
    host.isTTY = true;
    const captured = startConfigStdinCapture(
      "meta:config",
      input({ subcommand: "set", key: "name" }),
      createStdioRendererIO(),
      undefined,
      host,
    );
    expect(host.reads).toBe(0);
    if (captured === undefined) throw new Error("expected a captured read");
    const result = await Effect.runPromise(
      resolveConfigSetValue(
        { valueFile: "-" },
        { command: "meta:config", label: "config", subcommand: "set", key: "name" },
      ).pipe(
        Effect.provideService(CliInvocation, {
          cwd: dir,
          env: {},
          io: createBufferedRendererIO(),
          configStdinValue: captured.value,
          setExitCode: () => undefined,
        }),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
    });
    if (Result.isFailure(result)) expect(result.failure.remediation).toContain("lando config set");
  });

  test("a captured oversize value replays the cap refusal", async () => {
    const host = new FakeHostStdin([new Uint8Array(CONFIG_VALUE_FILE_MAX_BYTES + 100).fill(0x78)]);
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createStdioRendererIO(),
      undefined,
      host,
    );
    const exit = await captured?.value;
    expect(exit).toMatchObject({ _tag: "Failure" });
    if (exit !== undefined && Exit.isFailure(exit))
      expect(Cause.findErrorOption(exit.cause)).toMatchObject({
        _tag: "Some",
        value: { reason: "too-large" },
      });
  });

  test("aborting an unawaited capture settles it instead of holding the process", async () => {
    const host: HostStdinSource = {
      isTTY: false,
      read: () => new Promise<number>(() => undefined),
    };
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createStdioRendererIO(),
      undefined,
      host,
    );
    if (captured === undefined) throw new Error("expected a captured read");
    captured.abort();
    const exit = await captured.value;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });

  test("aborting an unawaited capture releases the host stdin it never consumed", async () => {
    // The abort only wins the race against the in-flight descriptor read;
    // without the release, a slow producer's pipe stays descriptor 0 and
    // can hold the process open past a bootstrap refusal (Bugbot, PR #4464).
    let releases = 0;
    const host: HostStdinSource = {
      isTTY: false,
      read: () => new Promise<number>(() => undefined),
      release: () => {
        releases += 1;
      },
    };
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createStdioRendererIO(),
      undefined,
      host,
    );
    if (captured === undefined) throw new Error("expected a captured read");
    captured.abort();
    const exit = await captured.value;
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(releases).toBe(1);
  });

  test("aborting an EAGAIN-retrying host read releases the host stdin", async () => {
    // The abort can also land in the retry wait between reads, not only
    // against an in-flight read; that path releases too.
    let releases = 0;
    const host: HostStdinSource = {
      isTTY: false,
      read: () => Promise.reject(Object.assign(new Error("again"), { code: "EAGAIN" })),
      release: () => {
        releases += 1;
      },
    };
    const fiber = Effect.runFork(
      readStdinConfigValue("app:config:set", "app:config", createBufferedRendererIO(), host),
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(releases).toBe(1);
  });

  test("aborting a slow captured read interrupts resolution instead of failing unreadable", async () => {
    // The producer delivered a partial value and then stalled; the
    // dispatcher's signal aborting the early capture must reach the
    // awaiting command as the interruption it is, never as an unreadable
    // value (exit 2) and never as the partial value.
    let reads = 0;
    const host: HostStdinSource = {
      isTTY: false,
      read: (buffer) => {
        reads += 1;
        if (reads > 1) return new Promise<number>(() => undefined);
        buffer.write("partial");
        return Promise.resolve("partial".length);
      },
    };
    const dispatcher = new AbortController();
    const captured = startConfigStdinCapture(
      "app:config:set",
      input({ key: "name" }),
      createStdioRendererIO(),
      dispatcher.signal,
      host,
    );
    if (captured === undefined) throw new Error("expected a captured read");
    const fiber = Effect.runFork(
      resolveConfigSetValue(
        { valueFile: "-" },
        { command: "app:config:set", label: "app:config", subcommand: "set", key: "name" },
      ).pipe(
        Effect.provideService(CliInvocation, {
          cwd: dir,
          env: {},
          io: createBufferedRendererIO(),
          configStdinValue: captured.value,
          setExitCode: () => undefined,
        }),
      ),
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    dispatcher.abort();
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });
});

describe("value-file path cancellation", () => {
  const settlesWithin = async <T>(pending: Promise<T>, ms = 1_000): Promise<T> =>
    Promise.race([
      pending,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("did not settle promptly")), ms),
      ),
    ]);

  const fakeStat = { dev: 0n, ino: 999_999_999n, isFIFO: () => false, isDirectory: () => false };

  test("aborting an EAGAIN-retrying read settles, closes the handle, and returns no partial value", async () => {
    let reads = 0;
    let closes = 0;
    const source: ValueFileSource = {
      stat: () => Promise.resolve(fakeStat),
      open: () =>
        Promise.resolve({
          stat: () => Promise.resolve(fakeStat),
          close: () => {
            closes += 1;
            return Promise.resolve();
          },
          read: (buffer, offset) => {
            reads += 1;
            if (reads === 1) {
              buffer.write("partial", offset);
              return Promise.resolve({ bytesRead: "partial".length });
            }
            return Promise.reject(Object.assign(new Error("again"), { code: "EAGAIN" }));
          },
        }),
    };
    const controller = new AbortController();
    const pending = readFileValue(join(dir, "device"), "app:config:set", controller.signal, source);
    setTimeout(() => controller.abort(new Error("interrupted")), 30);
    await expect(settlesWithin(pending)).rejects.toThrow("interrupted");
    expect(reads).toBeGreaterThan(2);
    expect(closes).toBe(1);
  });

  test("aborting a blocked open settles promptly and closes the handle when it lands", async () => {
    let closes = 0;
    let landOpen: (handle: Awaited<ReturnType<ValueFileSource["open"]>>) => void = () => undefined;
    const source: ValueFileSource = {
      stat: () => Promise.resolve({ ...fakeStat, isFIFO: () => true }),
      open: () =>
        new Promise((resolveOpen) => {
          landOpen = resolveOpen;
        }),
    };
    const controller = new AbortController();
    const pending = readFileValue(join(dir, "fifo"), "app:config:set", controller.signal, source);
    setTimeout(() => controller.abort(new Error("interrupted")), 10);
    await expect(settlesWithin(pending)).rejects.toThrow("interrupted");
    landOpen({
      stat: () => Promise.resolve(fakeStat),
      read: () => Promise.resolve({ bytesRead: 0 }),
      close: () => {
        closes += 1;
        return Promise.resolve();
      },
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 0));
    expect(closes).toBe(1);
  });

  test.skipIf(!posix)("aborting a writerless FIFO open settles instead of blocking forever", async () => {
    const fifo = join(dir, "writerless.fifo");
    execFileSync("mkfifo", [fifo]);
    const controller = new AbortController();
    const pending = readFileValue(fifo, "app:config:set", controller.signal);
    setTimeout(() => controller.abort(new Error("interrupted")), 50);
    try {
      await expect(settlesWithin(pending)).rejects.toThrow("interrupted");
    } finally {
      // Pair a writer with the unrecallable blocking open so it lands and
      // the late handle is closed instead of holding the test process.
      await writeFile(fifo, "late\n").catch(() => undefined);
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
  });

  test.skipIf(!posix)("interrupting resolution of a writerless FIFO settles as an interrupt", async () => {
    const fifo = join(dir, "interrupted.fifo");
    execFileSync("mkfifo", [fifo]);
    const fiber = Effect.runFork(
      resolveConfigSetValue(
        { valueFile: "interrupted.fifo" },
        { command: "app:config:set", label: "app:config", subcommand: "set", key: "name" },
      ).pipe(
        Effect.provideService(CliInvocation, {
          cwd: dir,
          env: {},
          io: createBufferedRendererIO(),
          setExitCode: () => undefined,
        }),
      ),
    );
    try {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      await settlesWithin(Effect.runPromise(Fiber.interrupt(fiber)));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } finally {
      await writeFile(fifo, "late\n").catch(() => undefined);
      await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
  });
});
