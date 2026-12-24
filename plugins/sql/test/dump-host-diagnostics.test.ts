import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DataTransferError, FileIoError } from "@lando/sdk/errors";
import { PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit, Option } from "effect";
import { readHostFile } from "../src/compression.ts";
import { prepareDumpFile } from "../src/dump-file.ts";
import { publishFile } from "./support/publish-file.ts";

let root = "";
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "lando-host-diagnostics-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  return Option.getOrThrow(Cause.findErrorOption(exit.cause));
};
const prepare = (path: string) =>
  prepareDumpFile({
    file: path,
    stagingDir: join(root, "stage"),
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
  });

test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "an admitted import that loses read permission reports source/read",
  async () => {
    const path = join(root, "source.sql");
    await fs.writeFile(path, "select 1;");
    await fs.chmod(path, 0);
    const error = failureOf(await Effect.runPromiseExit(Effect.scoped(prepare(path))));
    expect(error).toMatchObject({
      _tag: "DataTransferError",
      fromEndpoint: "hostPath",
      operation: "read",
      cause: { _tag: "FileIoError", path, operation: "read", reason: "permission-denied" },
    });
    expect(await fs.readdir(root)).toEqual(["source.sql"]);
  },
);

for (const compression of ["none", "gzip", "zstd"] as const) {
  test.each([
    ["UNRECOGNIZED", "unknown"],
    ["ENOENT", "not-found"],
  ] as const)(
    `${compression} import preserves the source/read role and %s reason after admission`,
    async (code, reason) => {
      const path = join(root, "source.sql");
      const bytes = new TextEncoder().encode("select 1;");
      const prefix =
        compression === "gzip"
          ? Bun.gzipSync(bytes)
          : compression === "zstd"
            ? Bun.zstdCompressSync(bytes)
            : bytes;
      await fs.writeFile(path, prefix);
      const handle = await fs.open(path);
      let reads = 0;
      const read = spyOn(Object.getPrototypeOf(handle), "read").mockImplementation(async () => {
        if (reads++ === 0) return { bytesRead: 4, buffer: new Uint8Array(prefix.subarray(0, 4)) };
        throw Object.assign(new Error("private SQL payload"), { code, secret: "password" });
      });
      try {
        const error = failureOf(await Effect.runPromiseExit(Effect.scoped(prepare(path))));
        expect(error).toBeInstanceOf(DataTransferError);
        expect(error).toMatchObject({
          fromEndpoint: "hostPath",
          operation: "read",
          cause: { _tag: "FileIoError", operation: "read", reason, path },
        });
        expect(JSON.stringify(error)).not.toMatch(/private SQL payload|UNRECOGNIZED|password/u);
        expect((await fs.readdir(root)).sort()).toEqual(
          compression === "none" ? ["source.sql"] : ["source.sql", "stage"],
        );
        if (compression !== "none") expect(await fs.readdir(join(root, "stage"))).toEqual([]);
      } finally {
        read.mockRestore();
        await handle.close();
      }
    },
  );
}

for (const compression of ["gzip", "zstd"] as const) {
  test(`${compression} export normalizes unknown read failures before the codec`, async () => {
    const path = join(root, "source.sql");
    const file = Bun.file(path);
    const stream = spyOn(file, "stream").mockReturnValue(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("private source bytes"));
        },
      }),
    );
    const open = spyOn(Bun, "file").mockReturnValue(file);
    try {
      const error = failureOf(
        await Effect.runPromiseExit(publishFile(join(root, "out"), readHostFile(path), compression)),
      );
      expect(error).toMatchObject({
        _tag: "DataTransferError",
        operation: "read",
        fromEndpoint: "hostPath",
        cause: { _tag: "FileIoError", path, operation: "read", reason: "unknown" },
      });
      expect(JSON.stringify(error)).not.toContain("private source bytes");
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      open.mockRestore();
      stream.mockRestore();
    }
  });

  test.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    `${compression} export reports an unreadable source`,
    async () => {
      const path = join(root, "source.sql");
      await fs.writeFile(path, "select 1;");
      await fs.chmod(path, 0);
      const error = failureOf(
        await Effect.runPromiseExit(publishFile(join(root, "out"), readHostFile(path), compression)),
      );
      expect(error).toMatchObject({
        _tag: "DataTransferError",
        operation: "read",
        cause: { _tag: "FileIoError", path, operation: "read", reason: "permission-denied" },
      });
      expect(await fs.readdir(root)).toEqual(["source.sql"]);
    },
  );

  test(`${compression} import persistence keeps the normalized destination cause and cleans staging`, async () => {
    const path = join(root, "source.sql");
    await fs.writeFile(
      path,
      compression === "gzip" ? Bun.gzipSync("select 1;") : Bun.zstdCompressSync("select 1;"),
    );
    const rename = spyOn(fs, "rename").mockRejectedValueOnce(
      Object.assign(new Error("private destination"), { code: "ENOSPC" }),
    );
    try {
      const error = failureOf(await Effect.runPromiseExit(Effect.scoped(prepare(path))));
      expect(error).toBeInstanceOf(DataTransferError);
      if (!(error instanceof DataTransferError) || !(error.cause instanceof FileIoError))
        throw new Error("expected safe transfer");
      expect(error).toMatchObject({ operation: "persist", toEndpoint: "hostPath" });
      expect(error.cause).toMatchObject({ operation: "persist", reason: "no-space" });
      expect(dirname(error.cause.path)).toBe(join(root, "stage"));
      expect(error.remediation).toBe(error.cause.remediation);
      expect(JSON.stringify(error)).not.toContain("private destination");
      expect(await fs.readdir(join(root, "stage"))).toEqual([]);
    } finally {
      rename.mockRestore();
    }
  });
}

test.each([1, 2])(
  "a refused privacy check at access %d has a FileIoError cause and cleans staging",
  async (access) => {
    const path = join(root, "source.gz");
    await fs.writeFile(path, Bun.gzipSync("select 1;"));
    let calls = 0;
    const error = failureOf(
      await Effect.runPromiseExit(
        Effect.scoped(
          prepareDumpFile({
            file: path,
            stagingDir: join(root, "stage"),
            privateFileAccess: {
              enforce: async () => {
                if (++calls === access) throw new PrivateFileAccessError("/refused");
              },
              verify: async () => undefined,
            },
          }),
        ),
      ),
    );
    expect(error).toBeInstanceOf(DataTransferError);
    if (!(error instanceof DataTransferError)) throw new Error("expected private-access transfer error");
    expect(error).toMatchObject({ operation: "stage", toEndpoint: "hostPath" });
    expect(error.cause).toMatchObject({ _tag: "FileIoError", operation: "stage", reason: "not-private" });
    expect(await fs.readdir(join(root, "stage"))).toEqual([]);
  },
);
