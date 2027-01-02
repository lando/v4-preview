import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { link, mkdtemp, open, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ValueFileSource, readFileValue } from "../../../src/cli/commands/config-value-file-path.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-value-file-source-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const posix = process.platform !== "win32";
const fakeStat = { dev: 0n, ino: 999_999_999n, isFIFO: () => false, isDirectory: () => false };
const input = { command: "app:config:set", flag: "value-file" } as const;

test.skipIf(!posix).each(["value.txt", "hardlink.txt"])(
  "reads %s from the start despite an inherited stdin offset on the same inode",
  async (name) => {
    const file = join(dir, "value.txt");
    await writeFile(file, "first\nsecond\n");
    await link(file, join(dir, "hardlink.txt"));
    const stdin = await open(file, "r");
    try {
      await stdin.read(Buffer.alloc(6), 0, 6, null);
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
            import { readFileValue } from "./core/src/cli/commands/config-value-file-path.ts";
            const result = await readFileValue(
              { file: process.argv.at(-1), command: "app:config:set", flag: "value-file" },
              new AbortController().signal,
            );
            console.log(JSON.stringify({ result, remaining: await Bun.stdin.text() }));
          `,
          join(dir, name),
        ],
        {
          cwd: resolve(import.meta.dirname, "../../../.."),
          stdin: stdin.fd,
          stdout: "pipe",
          stderr: "inherit",
          timeout: 5_000,
        },
      );
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual({
        result: { value: "first\nsecond" },
        remaining: "second\n",
      });
    } finally {
      await stdin.close();
    }
  },
);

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
    {
      cwd: resolve(import.meta.dirname, "../../../.."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const stdout = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const [terminal, ...aliases]: readonly [unknown, ...(readonly [string, unknown])[]] = JSON.parse(stdout);
  expect(terminal).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandStdioError", stream: "stdin", reason: "terminal" },
  });
  expect(aliases.map(([alias]) => alias)).toEqual(expect.arrayContaining(["/dev/stdin", "stdin-link"]));
  for (const [alias, result] of aliases) {
    expect(result, alias).toMatchObject({ _tag: "Success", success: { value: `via ${alias}` } });
  }
});

test("aborting a device read after EAGAIN discards partial bytes and closes the file", async () => {
  const retrying = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let reads = 0;
  const source: ValueFileSource = {
    stat: async () => fakeStat,
    open: async () => ({
      stat: async () => fakeStat,
      close: async () => closed.resolve(),
      read: async (buffer, offset) => {
        reads += 1;
        if (reads === 2) throw Object.assign(new Error("again"), { code: "EAGAIN" });
        if (reads === 3) {
          retrying.resolve();
          throw Object.assign(new Error("again"), { code: "EAGAIN" });
        }
        return { bytesRead: buffer.write("partial", offset) };
      },
    }),
  };
  const controller = new AbortController();
  const pending = readFileValue({ file: join(dir, "device"), ...input }, controller.signal, source);
  await retrying.promise;
  controller.abort(new Error("interrupted"));
  await expect(pending).rejects.toThrow("interrupted");
  await closed.promise;
});

const fifoOpening = (file: string) => {
  execFileSync("mkfifo", [file]);
  const opening = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const source: ValueFileSource = {
    stat: (path) => stat(path, { bigint: true }),
    open: async (path, flags) => {
      const pending = open(path, flags);
      opening.resolve();
      const handle = await pending;
      return {
        stat: (options) => handle.stat(options),
        read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
        close: async () => {
          await handle.close();
          closed.resolve();
        },
      };
    },
  };
  return { source, opening: opening.promise, closed: closed.promise };
};

test.skipIf(!posix)("a FIFO waits for a later writer and reads to EOF", async () => {
  const file = join(dir, "value.fifo");
  const { source, opening, closed } = fifoOpening(file);
  const pending = readFileValue({ file, ...input }, new AbortController().signal, source);
  await opening;
  await writeFile(file, "fifo-value\n");
  expect(await pending).toEqual({ value: "fifo-value" });
  await closed;
});

test.skipIf(!posix)("aborting a writerless FIFO settles, then closes the late handle", async () => {
  const file = join(dir, "value.fifo");
  const { source, opening, closed } = fifoOpening(file);
  const controller = new AbortController();
  const pending = readFileValue({ file, ...input }, controller.signal, source);
  await opening;
  controller.abort(new Error("interrupted"));
  try {
    await expect(pending).rejects.toThrow("interrupted");
  } finally {
    // Finish the outstanding kernel open even if the assertion fails.
    await open(file, "w").then((writer) => writer.close());
    await closed;
  }
});
