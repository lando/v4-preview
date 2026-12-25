import { expect, test } from "bun:test";
import { lstat, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Option } from "effect";
import { AtomicCommitAborted, writeFileAtomicScoped } from "../src/atomic.ts";

test("a beforeCommit abort leaves the target and removes the staged file", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-atomic-abort-"));
  try {
    const target = join(root, "app.env");
    await writeFile(target, "original\n");
    // Given a precondition that aborts after staging.
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        writeFileAtomicScoped(target, "replacement\n", {
          beforeCommit: async () => {
            throw new AtomicCommitAborted();
          },
        }),
      ),
    );
    // Then the abort surfaces as itself and the target keeps its bytes.
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("Expected an aborted write");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(AtomicCommitAborted);
    expect(await readFile(target, "utf8")).toBe("original\n");
    expect((await readdir(root)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a beforeCommit hook runs before the rename and can inspect the staged bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-atomic-order-"));
  try {
    const target = join(root, "app.env");
    await writeFile(target, "original\n");
    let staged: string | undefined;
    await Effect.runPromise(
      Effect.scoped(
        writeFileAtomicScoped(target, "replacement\n", {
          beforeCommit: async () => {
            // The target is still the old content while the new bytes are staged.
            staged = await readFile(target, "utf8");
          },
        }),
      ),
    );
    expect(staged).toBe("original\n");
    expect(await readFile(target, "utf8")).toBe("replacement\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const fallbackCodes = [
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EXDEV",
  "EMLINK",
  ...(process.platform === "win32" ? ["EISDIR"] : []),
] as const;

for (const code of fallbackCodes) {
  test(`create-only publishes when hard linking fails with ${code}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-atomic-fallback-"));
    try {
      const target = join(root, "app.env");
      await Effect.runPromise(
        writeFileAtomicScoped(target, "new content\n", {
          createOnly: true,
          linkFile: async () => {
            throw Object.assign(new Error("hard link unavailable"), { code });
          },
        }),
      );
      expect(await readFile(target, "utf8")).toBe("new content\n");
      expect(await readdir(root)).toEqual(["app.env"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const occupant of ["file", "dangling symlink"] as const) {
  test(`create-only fallback refuses a concurrently created ${occupant}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-atomic-fallback-"));
    try {
      const target = join(root, "app.env");
      const missing = join(root, "missing");
      const result = await Effect.runPromise(
        Effect.result(
          writeFileAtomicScoped(target, "new content\n", {
            createOnly: true,
            linkFile: async () => {
              if (occupant === "file") await writeFile(target, "user content\n");
              else await symlink(missing, target, "file");
              throw Object.assign(new Error("hard link unavailable"), { code: "ENOTSUP" });
            },
          }),
        ),
      );
      if (occupant === "file") expect(await readFile(target, "utf8")).toBe("user content\n");
      else expect(await readlink(target)).toBe(missing);
      expect(result).toMatchObject({ _tag: "Failure", failure: expect.any(AtomicCommitAborted) });
      expect(await readdir(root)).toEqual(["app.env"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const code of ["EIO", "EACCES", "ENOSPC", ...(process.platform === "win32" ? [] : ["EISDIR"])]) {
  test(`create-only propagates ${code} without publishing`, async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-atomic-fallback-"));
    try {
      const target = join(root, "app.env");
      const failure = Object.assign(new Error("hard link failed"), { code });
      const result = await Effect.runPromise(
        Effect.result(
          writeFileAtomicScoped(target, "new content\n", {
            createOnly: true,
            linkFile: async () => {
              throw failure;
            },
          }),
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure });
      await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
