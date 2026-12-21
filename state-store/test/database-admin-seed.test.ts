import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { databaseAdminSeedPath } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { privateWriteRemedy } from "@lando/paths/private-write";
import { safeTempBase } from "@lando/paths/testing";
import { Effect, Redacted, Result } from "effect";
import { deriveDatabaseAdminPassword } from "../src/database-admin-seed.ts";
import {
  databaseAdminSeedFailureOf,
  evaluateDatabaseAdminSeedRoot,
} from "../src/database-admin-seed-policy.ts";
import { PrivateFileAccessService } from "../src/private-file-access.ts";

const temp = safeTempBase();
const generation = "b4edd6d7-8640-4b39-a81b-f93f9e01e7d2";
const derive = (
  userDataRoot: string,
  overrides: Partial<Parameters<typeof deriveDatabaseAdminPassword<never>>[0]> = {},
) =>
  deriveDatabaseAdminPassword({
    userDataRoot,
    generation,
    family: "mssql",
    register: () => Effect.void,
    ...overrides,
  });

/** A local-only account database proving the current user's group private, shared, or unproven. */
const accountHost = (state: "private" | "shared" | "unproven"): PrivateGroupHost => {
  const uid = process.geteuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const name = userInfo().username || `user-${uid}`;
  const passwd = `${name}:x:${uid}:${gid}:User:/home/${name}:/bin/bash`;
  const group = `${state === "private" ? name : "shared-group"}:x:${gid}:`;
  return {
    exists: () => false,
    run: () => undefined,
    readPasswd: () => passwd,
    readGroup: () => (state === "unproven" ? undefined : group),
  };
};

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "concurrent callers publish one private seed and derive the same password",
  async () => {
    const root = await temp.mkdtemp("lando-db-seed-");
    try {
      const derived = await Effect.runPromise(
        Effect.all(
          Array.from({ length: 5 }, () => derive(root)),
          {
            concurrency: "unbounded",
          },
        ).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      const password = derived.map(Redacted.value);
      const file = databaseAdminSeedPath(root);
      expect(new Set(password).size).toBe(1);
      expect(password[0]).toMatch(/^L1a![A-Za-z0-9_-]{43}$/u);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      expect((await lstat(dirname(file))).mode & 0o777).toBe(0o700);
      expect(await readdir(dirname(file))).toEqual(["key.v1"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "read-only derivation never initializes a missing seed",
  async () => {
    const root = await temp.mkdtemp("lando-db-seed-");
    try {
      const derived = await Effect.runPromiseExit(
        derive(root, { mode: "read" }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(derived._tag).toBe("Failure");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "derives the versioned password and registers the seed encodings before returning",
  async () => {
    const root = await temp.mkdtemp("lando-db-seed-");
    try {
      const file = databaseAdminSeedPath(root);
      const seed = Buffer.alloc(32, 42);
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${seed.toString("base64url")}\n`, { mode: 0o600 });
      const registrations: string[][] = [];
      const [first, otherFamily, otherGeneration] = await Effect.runPromise(
        Effect.all([
          derive(root, {
            mode: "read",
            register: (values) =>
              Effect.sync(() => {
                registrations.push([...values]);
              }),
          }),
          derive(root, { family: "mongodb" }),
          derive(root, { generation: "aacdb8e8-fe33-4b58-9b3b-734f934e4e7e" }),
        ]).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      const password = Redacted.value(first);
      expect(password).toBe("L1a!nWwagrMnuBV9xS57WcOdYb0e_drcRpP5u4t7tZbq6EA");
      expect(new Set([password, Redacted.value(otherFamily), Redacted.value(otherGeneration)]).size).toBe(3);
      expect(registrations).toEqual([
        [seed.toString("base64url"), seed.toString("base64"), seed.toString("hex"), password],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test
  .skipIf(process.platform === "win32" || temp.skipReason !== undefined)
  .each(["malformed", "open-mode", "linked-file", "linked-directory", "directory"] as const)(
  "refuses %s seed storage without overwriting it",
  async (kind) => {
    const root = await temp.mkdtemp("lando-db-seed-");
    try {
      const file = databaseAdminSeedPath(root);
      const directory = dirname(file);
      const elsewhere = join(root, "elsewhere");
      const content = kind === "malformed" ? "not a seed\n" : `${Buffer.alloc(32).toString("base64url")}\n`;
      if (kind === "linked-directory") {
        await mkdir(elsewhere, { mode: 0o700 });
        await symlink(elsewhere, directory, "dir");
        await writeFile(file, content, { mode: 0o600 });
      } else {
        await mkdir(directory, { mode: 0o700 });
        if (kind === "directory") await mkdir(file, { mode: 0o700 });
        else if (kind === "linked-file") {
          await writeFile(elsewhere, content, { mode: 0o600 });
          await symlink(elsewhere, file);
        } else {
          await writeFile(file, content, { mode: 0o600 });
          if (kind === "open-mode") await chmod(file, 0o644);
        }
      }
      const before = await lstat(kind === "linked-directory" ? directory : file);
      await expect(
        Effect.runPromise(derive(root).pipe(Effect.provide(PrivateFileAccessService.layer))),
      ).rejects.toMatchObject({
        _tag: "StateStoreError",
        operation: "database admin seed",
      });
      const after = await lstat(kind === "linked-directory" ? directory : file);
      expect({ dev: after.dev, ino: after.ino, mode: after.mode }).toEqual({
        dev: before.dev,
        ino: before.ino,
        mode: before.mode,
      });
      if (kind !== "directory") expect(await readFile(file, "utf8")).toBe(content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined).each([
  { host: "private", mode: 0o775, accepted: true },
  { host: "shared", mode: 0o775, accepted: false, reason: "shared-group-writable" },
  { host: "unproven", mode: 0o775, accepted: false, reason: "group-unproven" },
  { host: "private", mode: 0o777, accepted: false, reason: "world-writable" },
] as const)(
  "a data root with mode $mode under a $host group is accepted: $accepted",
  async ({ host: hostState, mode, accepted, reason }) => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      await mkdir(root);
      await chmod(root, mode);
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost(hostState) }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      expect(Result.isSuccess(outcome)).toBe(accepted);
      if (Result.isFailure(outcome)) {
        if (reason === undefined) throw new TypeError("Expected a refusal reason");
        const error = outcome.failure;
        expect(error).toMatchObject({
          _tag: "StateStoreError",
          operation: "database admin seed",
          path: root,
        });
        expect(databaseAdminSeedFailureOf(error)).toMatchObject({
          _tag: "DatabaseAdminSeedRefusal",
          reason,
          path: root,
          mode,
        });
        expect(error.remediation.startsWith(privateWriteRemedy({ reason, path: root }))).toBe(true);
        expect(error.remediation).not.toContain("Do not replace an existing seed.");
        await expect(lstat(databaseAdminSeedPath(root))).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "warns not to replace an existing seed only when a seed file exists",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    const file = databaseAdminSeedPath(root);
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o775);
      const missing = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(missing)) throw new TypeError("Expected a root refusal");
      expect(missing.failure.remediation).not.toContain("Do not replace an existing seed.");

      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 5).toString("base64url")}\n`, { mode: 0o600 });
      const existing = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(existing)) throw new TypeError("Expected a root refusal");
      expect(existing.failure.remediation).toContain("Do not replace an existing seed.");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "refuses to create a seed when the data root's ancestry is shared-group writable",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o700);
      await chmod(parent, 0o775);
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected an ancestry refusal");
      const resolvedParent = await realpath(parent);
      const error = outcome.failure;
      expect(databaseAdminSeedFailureOf(error)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: resolvedParent,
        mode: 0o775,
      });
      expect(
        error.remediation.startsWith(
          privateWriteRemedy({ reason: "shared-group-writable", path: resolvedParent }),
        ),
      ).toBe(true);
      expect(error.remediation).not.toContain("Do not replace an existing seed.");
      await expect(lstat(databaseAdminSeedPath(root))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "refuses adopting an existing seed under an unsafe ancestor and reads it only in read mode",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      const file = databaseAdminSeedPath(root);
      const seed = Buffer.alloc(32, 7);
      const content = `${seed.toString("base64url")}\n`;
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, content, { mode: 0o600 });
      await chmod(parent, 0o775);
      const host = accountHost("shared");
      const adopting = await Effect.runPromise(
        Effect.result(derive(root, { host }).pipe(Effect.provide(PrivateFileAccessService.layer))),
      );
      if (Result.isSuccess(adopting)) throw new TypeError("Expected adoption to refuse an unsafe ancestor");
      const resolvedParent = await realpath(parent);
      expect(databaseAdminSeedFailureOf(adopting.failure)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: resolvedParent,
        mode: 0o775,
        seedExists: true,
      });
      expect(adopting.failure.remediation).toContain("Do not replace an existing seed.");
      expect(await readFile(file, "utf8")).toBe(content);
      await expect(lstat(join(root, "db-admin.lck"))).rejects.toMatchObject({ code: "ENOENT" });

      const read = await Effect.runPromise(
        derive(root, { mode: "read", host }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(Redacted.value(read)).toMatch(/^L1a!/u);
      expect(await readFile(file, "utf8")).toBe(content);
      await expect(lstat(join(root, "db-admin.lck"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "refuses a missing data root under a shared-group-writable ancestor without creating the root",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      await chmod(parent, 0o775);
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected an ancestry refusal");
      expect(databaseAdminSeedFailureOf(outcome.failure)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: await realpath(parent),
        mode: 0o775,
      });
      await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("shared") }),
      ).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: await realpath(parent),
        mode: 0o775,
      });
      await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "refuses a relative seed root under a shared-group-writable cwd without creating anything",
  async () => {
    const root = await realpath(await temp.mkdtemp("lando-db-seed-"));
    const previous = process.cwd();
    try {
      await chmod(root, 0o775);
      process.chdir(root);
      const host = accountHost("shared");
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: "data", host })).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: root,
        mode: 0o775,
      });
      const outcome = await Effect.runPromise(
        Effect.result(derive("data", { host }).pipe(Effect.provide(PrivateFileAccessService.layer))),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected a relative-root refusal");
      expect(databaseAdminSeedFailureOf(outcome.failure)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: root,
        mode: 0o775,
      });
      await expect(lstat(join(root, "data"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(join(root, "data", "db-admin.lck"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      process.chdir(previous);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "derives the checked and written root from one absolute spelling when the root ends with a backslash",
  async () => {
    const root = await realpath(await temp.mkdtemp("lando-db-seed-"));
    const weirdRoot = `${root}\\`;
    try {
      const host = accountHost("private");
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: weirdRoot, host })).toBeUndefined();
      const derived = await Effect.runPromise(
        derive(weirdRoot, { host }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(Redacted.value(derived)).toMatch(/^L1a!/u);
      expect((await lstat(databaseAdminSeedPath(root))).mode & 0o777).toBe(0o600);
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: weirdRoot, host })).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "writes a seed under the kernel path when the root contains a symlink and ..",
  async () => {
    const base = await realpath(await temp.mkdtemp("lando-db-seed-"));
    const elsewhere = join(base, "elsewhere");
    const root = `${base}/link/../data`;
    try {
      await mkdir(join(elsewhere, "x"), { recursive: true, mode: 0o700 });
      for (const dir of [base, elsewhere, join(elsewhere, "x")]) await chmod(dir, 0o700);
      await symlink(join(elsewhere, "x"), join(base, "link"), "dir");

      await chmod(elsewhere, 0o775);
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("shared") }),
      ).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: elsewhere,
        mode: 0o775,
      });

      await chmod(elsewhere, 0o700);
      const derived = await Effect.runPromise(
        derive(root, { host: accountHost("private") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(Redacted.value(derived)).toMatch(/^L1a!/u);
      const file = join(elsewhere, "data", "db-admin", "key.v1");
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      await expect(lstat(join(base, "data"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("private") }),
      ).toBeUndefined();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "recreates a seed that disappears after the existence probe and before open",
  async () => {
    const root = await realpath(await temp.mkdtemp("lando-db-seed-"));
    const file = databaseAdminSeedPath(root);
    const original = `${Buffer.alloc(32, 13).toString("base64url")}\n`;
    try {
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, original, { mode: 0o600 });
      let removed = false;
      const host = accountHost("private");
      const derived = await Effect.runPromise(
        derive(root, {
          host,
          beforeSeedOpen: async () => {
            if (removed) return;
            removed = true;
            await rm(file);
          },
        }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(removed).toBe(true);
      expect(Redacted.value(derived)).toMatch(/^L1a!/u);
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(file, "utf8")).not.toBe(original);
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host })).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "reads an existing seed under an unsafe ancestor without taking the lock",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    const file = databaseAdminSeedPath(root);
    const lock = join(root, "db-admin.lck");
    try {
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 11).toString("base64url")}\n`, { mode: 0o600 });
      await chmod(parent, 0o775);
      const host = accountHost("shared");
      const derived = await Effect.runPromise(
        derive(root, { mode: "read", host }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(Redacted.value(derived)).toMatch(/^L1a!/u);
      await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });

      // A hostile lock sentinel must not matter to the read path.
      await symlink(join(parent, "elsewhere"), lock);
      const again = await Effect.runPromise(
        derive(root, { mode: "read", host }).pipe(Effect.provide(PrivateFileAccessService.layer)),
      );
      expect(Redacted.value(again)).toBe(Redacted.value(derived));
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "a missing seed takes the locked create path",
  async () => {
    const root = await temp.mkdtemp("lando-db-seed-");
    const lock = join(root, "db-admin.lck");
    try {
      await symlink(join(root, "elsewhere"), lock);
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("private") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected the lock to refuse");
      expect(outcome.failure).toMatchObject({
        _tag: "StateStoreError",
        operation: "database admin seed",
      });
      await expect(lstat(databaseAdminSeedPath(root))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(lock)).isSymbolicLink()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "refuses a seed root that becomes a symlink between the walk and mkdir",
  async () => {
    const parent = await realpath(await temp.mkdtemp("lando-db-seed-"));
    const root = join(parent, "data");
    const elsewhere = join(parent, "elsewhere");
    try {
      await mkdir(elsewhere, { mode: 0o700 });
      await chmod(parent, 0o1777);
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, {
            host: accountHost("private"),
            beforeMkdir: async (path) => {
              if (path === root) await symlink(elsewhere, root, "dir");
            },
          }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected a racing creator to be refused");
      expect(databaseAdminSeedFailureOf(outcome.failure)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "symlink",
        path: root,
      });
      expect(await readdir(elsewhere)).toEqual([]);
      expect((await lstat(root)).isSymbolicLink()).toBe(true);
    } finally {
      await chmod(parent, 0o700).catch(() => {});
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "the read-only evaluator treats missing roots and seeds as no refusal",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      // A missing data root is not a refusal.
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("shared") }),
      ).toBeUndefined();
      // Neither is a missing seed under a safe root.
      await mkdir(root, { mode: 0o700 });
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("shared") }),
      ).toBeUndefined();
      // An existing seed adopts full ancestry in default/auto mode; beginning a read still checks
      // only the root and storage leaves.
      const file = databaseAdminSeedPath(root);
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 3).toString("base64url")}\n`, { mode: 0o600 });
      await chmod(parent, 0o775);
      const resolvedParent = await realpath(parent);
      expect(
        await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, host: accountHost("shared") }),
      ).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: resolvedParent,
        mode: 0o775,
        seedExists: true,
      });
      expect(
        await evaluateDatabaseAdminSeedRoot({
          userDataRoot: root,
          mode: "adopt",
          host: accountHost("shared"),
        }),
      ).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: resolvedParent,
        mode: 0o775,
        seedExists: true,
      });
      expect(
        await evaluateDatabaseAdminSeedRoot({
          userDataRoot: root,
          mode: "read",
          host: accountHost("shared"),
        }),
      ).toBeUndefined();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test
  .skipIf(process.platform === "win32" || temp.skipReason !== undefined)
  .each(["ancestor", "root"] as const)(
  "refuses a create through a symlinked $kind whose target ancestry is shared-group writable",
  async (kind) => {
    const sharedParent = await temp.mkdtemp("lando-db-seed-shared-");
    const linkBase = await temp.mkdtemp("lando-db-seed-link-");
    try {
      await chmod(sharedParent, 0o775);
      const target = join(sharedParent, "target");
      const data = join(target, "data");
      await mkdir(target, { mode: 0o700 });
      if (kind === "ancestor") await mkdir(data, { mode: 0o700 });
      const link = kind === "ancestor" ? join(linkBase, "link") : join(linkBase, "root-link");
      await symlink(target, link, "dir");
      const root = kind === "ancestor" ? join(linkBase, "link", "data") : link;
      const outcome = await Effect.runPromise(
        Effect.result(
          derive(root, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (Result.isSuccess(outcome)) throw new TypeError("Expected an ancestry refusal");
      const resolvedShared = await realpath(sharedParent);
      expect(databaseAdminSeedFailureOf(outcome.failure)).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: resolvedShared,
        mode: 0o775,
      });
      await expect(lstat(databaseAdminSeedPath(root))).rejects.toMatchObject({ code: "ENOENT" });
      const targetData = kind === "ancestor" ? data : target;
      await expect(lstat(join(targetData, "db-admin"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(join(targetData, "db-admin.lck"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(sharedParent, { recursive: true, force: true });
      await rm(linkBase, { recursive: true, force: true });
    }
  },
);

test
  .skipIf(process.platform === "win32" || temp.skipReason !== undefined)
  .each(["ancestor", "root"] as const)("accepts a symlinked but trusted $kind layout", async (kind) => {
  const targetParent = await temp.mkdtemp("lando-db-seed-target-");
  const linkBase = await temp.mkdtemp("lando-db-seed-link-");
  try {
    const target = join(targetParent, "target");
    await mkdir(target, { mode: 0o700 });
    const root = kind === "ancestor" ? join(target, "data") : join(linkBase, "root-link");
    if (kind === "ancestor") await mkdir(root, { mode: 0o700 });
    const link = kind === "ancestor" ? join(linkBase, "link") : root;
    await symlink(target, link, "dir");
    const dataRoot = kind === "ancestor" ? join(linkBase, "link", "data") : root;
    const password = await Effect.runPromise(
      derive(dataRoot, { host: accountHost("shared") }).pipe(Effect.provide(PrivateFileAccessService.layer)),
    );
    expect(Redacted.value(password)).toMatch(/^L1a!/u);
    expect((await lstat(databaseAdminSeedPath(dataRoot))).mode & 0o777).toBe(0o600);
    expect(
      await evaluateDatabaseAdminSeedRoot({
        userDataRoot: dataRoot,
        host: accountHost("shared"),
      }),
    ).toBeUndefined();
    expect((await lstat(dirname(databaseAdminSeedPath(dataRoot)))).mode & 0o777).toBe(0o700);
  } finally {
    await rm(targetParent, { recursive: true, force: true });
    await rm(linkBase, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "the create evaluator refuses a missing root while auto walks its existing ancestors",
  async () => {
    const parent = await temp.mkdtemp("lando-db-seed-");
    const root = join(parent, "data");
    try {
      await chmod(parent, 0o775);
      const host = accountHost("shared");
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, mode: "create", host })).toMatchObject(
        { _tag: "DatabaseAdminSeedRefusal", reason: "not-directory", path: root },
      );
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, mode: "read", host })).toBeUndefined();
      expect(await evaluateDatabaseAdminSeedRoot({ userDataRoot: root, mode: "auto", host })).toMatchObject({
        _tag: "DatabaseAdminSeedRefusal",
        reason: "shared-group-writable",
        path: await realpath(parent),
        mode: 0o775,
      });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);
