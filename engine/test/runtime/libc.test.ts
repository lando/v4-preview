import { expect, test } from "bun:test";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { darwinIgnoresInterrupt, fileStatusFlags } from "../../src/runtime/libc.ts";
import { excludeFromTimeMachine } from "../../src/scratch-app/backup-exclusion.ts";

test.skipIf(process.platform === "win32")("file-status flags round-trip O_NONBLOCK on an owned FIFO", () => {
  // Given a private FIFO writer and an independent three-argument F_GETFL oracle.
  const dir = mkdtempSync(join(tmpdir(), "lando-libc-"));
  try {
    const path = join(dir, "pipe");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const read = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const write = openSync(path, constants.O_WRONLY | constants.O_APPEND);
      try {
        const { dlopen }: typeof import("bun:ffi") = require("bun:ffi");
        const oracle = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
          fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
        });
        try {
          const flags = fileStatusFlags();
          if (flags === undefined) throw new Error("Expected native file-status bindings");
          const original = oracle.symbols.fcntl(write, 3, 0);
          expect(original).toBeGreaterThanOrEqual(0);
          expect(flags.get(write)).toBe(original);
          // When the shared binding sets and then clears O_NONBLOCK.
          expect(flags.set(write, original | flags.nonblock)).toBe(0);
          // Then the independent oracle observes each transition without losing O_APPEND.
          expect(oracle.symbols.fcntl(write, 3, 0)).toBe(original | flags.nonblock);
          expect(flags.set(write, original & ~flags.nonblock)).toBe(0);
          expect(oracle.symbols.fcntl(write, 3, 0)).toBe(original & ~flags.nonblock);
        } finally {
          oracle.close();
        }
      } finally {
        closeSync(write);
      }
    } finally {
      closeSync(read);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("Darwin interrupt disposition query returns a boolean", () => {
  // Given the current process's inherited signal disposition.
  // When the shared libc binding queries it without changing it.
  const ignored = darwinIgnoresInterrupt();
  // Then hosts can safely use the result to choose their interrupt listeners.
  expect(typeof ignored).toBe("boolean");
});

test.skipIf(process.platform !== "darwin")(
  "Darwin backup exclusion matches tmutil and survives a rename",
  () => {
    // Given one directory excluded by tmutil and one by the shared libc binding.
    const root = mkdtempSync(join(tmpdir(), "lando-backup-exclusion-"));
    try {
      const reference = join(root, "reference");
      const staging = join(root, "staging copy");
      const published = join(root, "published copy");
      mkdirSync(reference);
      mkdirSync(staging);
      expect(Bun.spawnSync(["/usr/bin/tmutil", "addexclusion", reference]).exitCode).toBe(0);
      expect(excludeFromTimeMachine(staging)).toBe(true);
      // When the marked directory moves.
      renameSync(staging, published);
      // Then macOS reports the same exclusion for both.
      const attribute = (path: string) =>
        Bun.spawnSync([
          "/usr/bin/xattr",
          "-px",
          "com.apple.metadata:com_apple_backup_excludeItem",
          path,
        ]).stdout.toString();
      expect(attribute(reference)).not.toBe("");
      expect(attribute(published)).toBe(attribute(reference));
      expect(Bun.spawnSync(["/usr/bin/tmutil", "isexcluded", published]).stdout.toString()).toContain(
        "[Excluded]",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  // Each tmutil call can take more than 10 seconds on a hosted macOS runner.
  { timeout: 90_000 },
);

test.skipIf(process.platform === "darwin")("backup exclusion does nothing off macOS", () => {
  expect(excludeFromTimeMachine(tmpdir())).toBe(false);
});
