import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveHostDirectory,
  resolveHostPath,
  resolveInvocationDirectory,
} from "@lando/paths/host-directory";

test("resolves an existing aliased invocation directory and rejects a missing directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-invocation-directory-"));
  try {
    const actual = join(root, "actual");
    const alias = join(root, "alias");
    const nested = join(actual, "..backups");
    await mkdir(nested, { recursive: true });
    await symlink(actual, alias, "junction");
    expect(await resolveInvocationDirectory(join(alias, "..backups"))).toBe(await realpath(nested));
    await expect(resolveInvocationDirectory(join(alias, "missing"))).rejects.toThrow();
    await writeFile(join(actual, "file"), "not a directory");
    await expect(resolveInvocationDirectory(join(actual, "file"))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supplies explicit Windows drive context when preparing a host directory", async () => {
  const lookedUp: string[] = [];
  const result = await resolveHostDirectory(
    {
      requestedCwd: "D:project",
      baseCwd: "C:\\session",
      platform: "win32",
      env: { "=D:": "D:\\work" },
    },
    async (path) => {
      lookedUp.push(path);
      return "D:\\work\\project";
    },
  );
  expect(lookedUp).toEqual(["D:\\work\\project\\"]);
  expect(result).toBe("D:\\work\\project");
});

test("anchors Windows root-relative and drive-relative paths to supplied host context", () => {
  const base = { baseCwd: "C:\\session", platform: "win32" as const, env: { "=D:": "D:\\work" } };
  expect(resolveHostPath({ ...base, requestedCwd: "\\backup.sql" })).toBe("C:\\backup.sql");
  expect(resolveHostPath({ ...base, requestedCwd: "D:backup.sql" })).toBe("D:\\work\\backup.sql");
  expect(resolveHostPath({ ...base, requestedCwd: "D:\\backup.sql" })).toBe("D:\\backup.sql");
  expect(resolveHostPath({ ...base, requestedCwd: "..backups\\dump.sql" })).toBe(
    "C:\\session\\..backups\\dump.sql",
  );
});
