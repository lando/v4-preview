import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { databaseAdminSeedPath, makeLandoPaths } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { safeTempBase } from "@lando/paths/testing";
import { PathsService } from "@lando/sdk/services";
import { deriveDatabaseAdminPassword } from "@lando/state-store/database-admin-seed";
import { databaseAdminSeedFailureOf } from "@lando/state-store/database-admin-seed-policy";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import type { DoctorFinding } from "../../src/cli/commands/doctor-contract";
import { databaseAdminSeedRootDoctor } from "../../src/cli/commands/doctor-database-admin-seed";

const temp = safeTempBase();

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

const pathsFor = (userDataRoot: string) =>
  makeLandoPaths({
    env: {},
    sources: { user: false, env: false },
    userDataRoot,
    userCacheRoot: join(userDataRoot, "cache"),
    userConfRoot: join(userDataRoot, "conf"),
    systemPluginRoot: join(userDataRoot, "plugins"),
  });

const run = (
  userDataRoot: string,
  host: PrivateGroupHost,
  redact: (text: string) => string = (text) => text,
): Promise<readonly DoctorFinding[]> =>
  Effect.runPromise(
    databaseAdminSeedRootDoctor(redact, { host }).pipe(
      Effect.provideService(PathsService, pathsFor(userDataRoot)),
    ),
  ).then(({ checks }) => checks);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "passes a data root with a proven private group and reports it in context",
  async () => {
    const root = await temp.mkdtemp("lando-doctor-seed-");
    try {
      await chmod(root, 0o775);
      const checks = await run(root, accountHost("private"));
      expect(checks.map((check) => [check.name, check.status, check.context])).toEqual([
        ["database-admin-seed-root", "pass", { path: root }],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "warns a shared-group-writable data root with its mode and manual remedy",
  async () => {
    const root = await temp.mkdtemp("lando-doctor-seed-");
    try {
      await chmod(root, 0o775);
      const checks = await run(root, accountHost("shared"));
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        name: "database-admin-seed-root",
        status: "warn",
        recovery: "manual",
        context: { reason: "shared-group-writable", path: root, mode: "0775" },
      });
      expect(checks[0]?.solutions[0]?.kind).toBe("manual");
      expect(checks[0]?.solutions[0]?.description).toContain(`chmod g-w '${root}'`);
      expect(checks[0]?.solutions[0]?.description).not.toContain("Do not replace an existing seed.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "adds the seed replacement warning when a seed already exists",
  async () => {
    const root = await temp.mkdtemp("lando-doctor-seed-");
    try {
      const file = databaseAdminSeedPath(root);
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 6).toString("base64url")}\n`, { mode: 0o600 });
      await chmod(root, 0o775);
      const checks = await run(root, accountHost("shared"));
      expect(checks[0]?.solutions[0]?.description).toContain("Do not replace an existing seed.");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "warns an unsafe ancestor on the create path when the seed is missing",
  async () => {
    const parent = await temp.mkdtemp("lando-doctor-seed-");
    const root = join(parent, "data");
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(parent, 0o775);
      const resolvedParent = await realpath(parent);
      const checks = await run(root, accountHost("shared"));
      expect(checks[0]).toMatchObject({
        name: "database-admin-seed-root",
        status: "warn",
        context: {
          reason: "shared-group-writable",
          path: resolvedParent,
          mode: "0775",
        },
      });
      expect(checks[0]?.solutions[0]?.description).toContain(`chmod g-w '${resolvedParent}'`);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "passes a missing data root and a missing seed under a safe root",
  async () => {
    const parent = await temp.mkdtemp("lando-doctor-seed-");
    const root = join(parent, "data");
    try {
      expect(await run(root, accountHost("shared"))).toMatchObject([
        { name: "database-admin-seed-root", status: "pass", context: { path: root } },
      ]);
      await mkdir(root, { mode: 0o700 });
      expect(await run(root, accountHost("shared"))).toMatchObject([
        { name: "database-admin-seed-root", status: "pass", context: { path: root } },
      ]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined)(
  "warns an existing seed under an unsafe ancestor and redacts reported paths",
  async () => {
    const parent = await temp.mkdtemp("lando-doctor-secret-");
    const root = join(parent, "data");
    const secret = "TOP_SECRET_PATH_TOKEN";
    const marked = await temp.mkdtemp(`lando-doctor-${secret}-`);
    const markedRoot = join(marked, "data");
    try {
      const file = databaseAdminSeedPath(root);
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 4).toString("base64url")}\n`, { mode: 0o600 });
      await chmod(parent, 0o775);
      const resolvedParent = await realpath(parent);
      const checks = await run(root, accountHost("shared"));
      expect(checks[0]).toMatchObject({
        name: "database-admin-seed-root",
        status: "warn",
        context: {
          reason: "shared-group-writable",
          path: resolvedParent,
          mode: "0775",
        },
      });
      expect(checks[0]?.solutions[0]?.description).toContain("Do not replace an existing seed.");

      await mkdir(markedRoot, { mode: 0o700 });
      await chmod(markedRoot, 0o775);
      const redact = (text: string) => text.replaceAll(secret, "[redacted]");
      const redactedChecks = await run(markedRoot, accountHost("shared"), redact);
      expect(redactedChecks[0]).toMatchObject({
        status: "warn",
        context: { reason: "shared-group-writable" },
      });
      expect(redactedChecks[0]?.context.path).toContain("[redacted]");
      expect(JSON.stringify(redactedChecks)).not.toContain(secret);
    } finally {
      await rm(parent, { recursive: true, force: true });
      await rm(marked, { recursive: true, force: true });
    }
  },
);

type ParityLayout = {
  readonly name: string;
  readonly expected: { readonly reason: string } | "pass";
  readonly setup: (base: string) => Promise<{ readonly root: string; readonly path: string }>;
};

const parityLayouts: ReadonlyArray<ParityLayout> = [
  {
    name: "shared-group-writable data root",
    expected: { reason: "shared-group-writable" },
    setup: async (base) => {
      const root = join(base, "data");
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o775);
      return { root, path: root };
    },
  },
  {
    name: "data root is not a directory",
    expected: { reason: "not-directory" },
    setup: async (base) => {
      const root = join(base, "data");
      await writeFile(root, "not a directory\n");
      return { root, path: root };
    },
  },
  {
    name: "seed directory is a symlink",
    expected: { reason: "symlink" },
    setup: async (base) => {
      const root = join(base, "data");
      const elsewhere = join(base, "elsewhere");
      await mkdir(root, { mode: 0o700 });
      await mkdir(elsewhere, { mode: 0o700 });
      await symlink(elsewhere, join(root, "db-admin"), "dir");
      return { root, path: dirname(databaseAdminSeedPath(root)) };
    },
  },
  {
    name: "seed directory has insecure mode",
    expected: { reason: "insecure-mode" },
    setup: async (base) => {
      const root = join(base, "data");
      const directory = join(root, "db-admin");
      await mkdir(root, { mode: 0o700 });
      await mkdir(directory, { mode: 0o700 });
      await chmod(directory, 0o755);
      return { root, path: directory };
    },
  },
  {
    name: "seed file has insecure mode",
    expected: { reason: "insecure-mode" },
    setup: async (base) => {
      const root = join(base, "data");
      const file = databaseAdminSeedPath(root);
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 9).toString("base64url")}\n`, { mode: 0o600 });
      await chmod(file, 0o644);
      return { root, path: file };
    },
  },
  {
    name: "seed path is a directory",
    expected: { reason: "not-regular-file" },
    setup: async (base) => {
      const root = join(base, "data");
      const file = databaseAdminSeedPath(root);
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await mkdir(file, { mode: 0o700 });
      return { root, path: file };
    },
  },
  {
    name: "seed file is a symlink",
    expected: { reason: "symlink" },
    setup: async (base) => {
      const root = join(base, "data");
      const file = databaseAdminSeedPath(root);
      const elsewhere = join(base, "seed");
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(elsewhere, `${Buffer.alloc(32, 9).toString("base64url")}\n`, { mode: 0o600 });
      await symlink(elsewhere, file);
      return { root, path: file };
    },
  },
  {
    name: "missing root under a shared-group-writable ancestor",
    expected: { reason: "shared-group-writable" },
    setup: async (base) => {
      const parent = join(base, "parent");
      await mkdir(parent, { mode: 0o700 });
      await chmod(parent, 0o775);
      return { root: join(parent, "data"), path: await realpath(parent) };
    },
  },
  {
    name: "symlinked ancestor whose target ancestor is shared-group writable",
    expected: { reason: "shared-group-writable" },
    setup: async (base) => {
      const shared = join(base, "shared");
      const target = join(shared, "target");
      const links = join(base, "links");
      await mkdir(shared, { mode: 0o700 });
      await chmod(shared, 0o775);
      await mkdir(target, { mode: 0o700 });
      await mkdir(join(target, "data"), { mode: 0o700 });
      await mkdir(links, { mode: 0o700 });
      await symlink(target, join(links, "link"), "dir");
      return { root: join(links, "link", "data"), path: await realpath(shared) };
    },
  },
  {
    name: "symlinked data root whose target ancestor is shared-group writable",
    expected: { reason: "shared-group-writable" },
    setup: async (base) => {
      const shared = join(base, "shared");
      const target = join(shared, "target");
      await mkdir(shared, { mode: 0o700 });
      await chmod(shared, 0o775);
      await mkdir(target, { mode: 0o700 });
      const root = join(base, "root-link");
      await symlink(target, root, "dir");
      return { root, path: await realpath(shared) };
    },
  },
  {
    name: "existing seed under an unsafe ancestor",
    expected: { reason: "shared-group-writable" },
    setup: async (base) => {
      const parent = join(base, "parent");
      const root = join(parent, "data");
      const file = databaseAdminSeedPath(root);
      await mkdir(parent, { mode: 0o700 });
      await chmod(parent, 0o775);
      await mkdir(root, { mode: 0o700 });
      await mkdir(dirname(file), { mode: 0o700 });
      await writeFile(file, `${Buffer.alloc(32, 9).toString("base64url")}\n`, { mode: 0o600 });
      return { root, path: await realpath(parent) };
    },
  },
  {
    name: "trusted symlinked ancestor",
    expected: "pass",
    setup: async (base) => {
      const target = join(base, "target");
      const links = join(base, "links");
      await mkdir(target, { mode: 0o700 });
      await mkdir(join(target, "data"), { mode: 0o700 });
      await mkdir(links, { mode: 0o700 });
      await symlink(target, join(links, "link"), "dir");
      const root = join(links, "link", "data");
      return { root, path: root };
    },
  },
  {
    name: "trusted symlinked data root",
    expected: "pass",
    setup: async (base) => {
      const target = join(base, "target");
      await mkdir(target, { mode: 0o700 });
      const root = join(base, "root-link");
      await symlink(target, root, "dir");
      return { root, path: root };
    },
  },
  {
    name: "missing root under a safe ancestor",
    expected: "pass",
    setup: async (base) => {
      const root = join(base, "data");
      return { root, path: root };
    },
  },
];

test.skipIf(process.platform === "win32" || temp.skipReason !== undefined).each(parityLayouts)(
  "doctor and writer agree on $name",
  async ({ expected, setup }) => {
    const base = await temp.mkdtemp("lando-doctor-seed-parity-");
    try {
      const { root, path } = await setup(base);
      const host = accountHost("shared");
      const checks = await run(root, host);
      const outcome = await Effect.runPromise(
        Effect.result(
          deriveDatabaseAdminPassword({
            userDataRoot: root,
            family: "mssql",
            generation: "b4edd6d7-8640-4b39-a81b-f93f9e01e7d2",
            host,
            register: () => Effect.void,
          }).pipe(Effect.provide(PrivateFileAccessService.layer)),
        ),
      );
      if (expected === "pass") {
        expect(checks).toMatchObject([
          { name: "database-admin-seed-root", status: "pass", context: { path: root } },
        ]);
        expect(Result.isSuccess(outcome)).toBe(true);
      } else {
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({
          name: "database-admin-seed-root",
          status: "warn",
          context: { reason: expected.reason, path },
        });
        if (Result.isSuccess(outcome)) throw new TypeError("Expected the writer to refuse");
        expect(databaseAdminSeedFailureOf(outcome.failure)).toMatchObject({
          _tag: "DatabaseAdminSeedRefusal",
          reason: expected.reason,
          path,
        });
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
