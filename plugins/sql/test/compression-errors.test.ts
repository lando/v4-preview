import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataTransferError, FileIoError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Option, Stream } from "effect";

import { readHostFile } from "../src/compression.ts";
import { publishFile } from "./support/publish-file.ts";

/** A dump that records whether its client ever ran. */
const recordedDump = () => {
  const dump = {
    started: false,
    source: Stream.fromEffect(
      Effect.sync(() => {
        dump.started = true;
        return new TextEncoder().encode("select 1;");
      }),
    ),
  };
  return dump;
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): DataTransferError => {
  if (!Exit.isFailure(exit)) throw new Error("expected compression failure");
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(DataTransferError);
  if (!(error instanceof DataTransferError)) throw new Error("expected transfer error");
  return error;
};

describe("export filesystem failures", () => {
  let root = "";
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "lando-compression-errors-"));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32").each(["none", "gzip"] as const)(
    "#2021 a denied destination fails a %s export before the dump starts and keeps the existing file",
    async (compression) => {
      const destination = join(root, "dump.sql.gz");
      await fs.writeFile(destination, "previous dump");
      await fs.chmod(root, 0o555);
      const dump = recordedDump();
      try {
        const error = failureOf(
          await Effect.runPromiseExit(publishFile(destination, dump.source, compression)),
        );
        expect(error).toMatchObject({
          toEndpoint: "hostPath",
          operation: "persist",
          message: expect.stringContaining(destination),
        });
        expect(error.cause).toMatchObject({
          _tag: "FileIoError",
          path: destination,
          operation: "persist",
          reason: "permission-denied",
        });
        expect(error.remediation).toMatch(/permissions/iu);
        expect(error.remediation).not.toMatch(/disk space/iu);
        expect(dump.started).toBe(false);
        expect(await fs.readFile(destination, "utf8")).toBe("previous dump");
        expect(await fs.readdir(root)).toEqual(["dump.sql.gz"]);
      } finally {
        await fs.chmod(root, 0o755);
      }
    },
  );

  test("reports an invalid parent path without blaming disk space or starting the dump", async () => {
    const parent = join(root, "file");
    await fs.writeFile(parent, "keep me");
    const dump = recordedDump();
    const destination = join(parent, "dump.sql.zst");
    const error = failureOf(await Effect.runPromiseExit(publishFile(destination, dump.source, "zstd")));
    expect(error.remediation).toMatch(/directory/iu);
    expect(error.remediation).not.toMatch(/disk space/iu);
    expect(error.cause).toMatchObject({
      _tag: "FileIoError",
      path: destination,
      operation: "persist",
    });
    expect(dump.started).toBe(false);
    expect(await fs.readFile(parent, "utf8")).toBe("keep me");
  });

  // Real disk exhaustion cannot safely be induced in the shared host filesystem.
  test("normalizes an ENOSPC destination failure and forwards safe guidance before the dump starts", async () => {
    const cause = Object.assign(new Error("HOSTILE_MESSAGE"), {
      code: "ENOSPC",
      stack: "HOSTILE_STACK",
      payload: "HOSTILE_PAYLOAD",
      cause: { message: "HOSTILE_CAUSE" },
    });
    const destination = join(root, "dump.sql.gz");
    const dump = recordedDump();
    const opened = spyOn(fs, "open").mockRejectedValueOnce(cause);
    try {
      const error = failureOf(await Effect.runPromiseExit(publishFile(destination, dump.source, "gzip")));
      expect(error).toMatchObject({ toEndpoint: "hostPath", operation: "persist" });
      expect(error.cause).toMatchObject({
        _tag: "FileIoError",
        operation: "persist",
        path: destination,
        reason: "no-space",
      });
      expect(error.cause).toBeInstanceOf(FileIoError);
      if (!(error.cause instanceof FileIoError)) throw new Error("expected safe cause");
      expect(error.remediation).toBe(error.cause.remediation);
      expect(error.cause.cause).toBeUndefined();
      expect(`${error.stack}\n${error.cause.stack}\n${JSON.stringify(error)}`).not.toMatch(/HOSTILE_/u);
      expect(dump.started).toBe(false);
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      opened.mockRestore();
    }
  });

  test.each(["gzip", "zstd"] as const)(
    "retains a missing %s source cause instead of diagnosing disk space",
    async (compression) => {
      const error = failureOf(
        await Effect.runPromiseExit(
          publishFile(join(root, "dump.sql.gz"), readHostFile(join(root, "missing.sql")), compression),
        ),
      );
      expect(error).toMatchObject({ fromEndpoint: "hostPath", operation: "read" });
      expect(error.cause).toMatchObject({
        _tag: "FileIoError",
        operation: "read",
        path: join(root, "missing.sql"),
        reason: "not-found",
      });
      expect(error.remediation).not.toMatch(/disk space/iu);
      expect(await fs.readdir(root)).toEqual([]);
    },
  );
});
