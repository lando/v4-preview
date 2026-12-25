import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateRuntimeDirName } from "@lando/container-runtime/podman/managed-invocation";
import type {
  ManagedRuntimeDirFsSeam,
  ManagedRuntimeDirStat,
} from "@lando/container-runtime/podman/managed-runtime-base";
import { resolveManagedRuntimeBase } from "@lando/container-runtime/podman/managed-runtime-base";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { UninstallRelocatedStorageError } from "../../src/install/relocated-storage-refusal.ts";
import { defaultRemoveRuntimeDir } from "../../src/operations/uninstall-runtime-dir.ts";
import { UninstallRuntimeDirError } from "../../src/operations/uninstall-runtime-error.ts";

const runtimeBaseUnavailableError = () =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: "private runtime base unavailable",
    remediation: "Restore an owner-only runtime base.",
  });

const fixture = (options: { readonly populateStorage?: boolean } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "lando-purge-private-"));
  const runtimeDir = join(root, "runtime");
  const privateDir = join(root, "session", "lando-0123456789abcdef");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  writeFileSync(join(runtimeDir, "bin", "podman"), "fixture");
  if (options.populateStorage ?? true) {
    mkdirSync(join(runtimeDir, "storage"));
    writeFileSync(join(runtimeDir, "storage", "storage.lock"), "");
  }
  return {
    root,
    runtimeDir,
    privateDir,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

interface TeardownBaseNode {
  readonly present: boolean;
  readonly gid: number;
  readonly mode: number;
}

const makeMutableTeardownFs = (input: {
  readonly uid: number;
  readonly runtimeDir: string;
  readonly runUser: string;
  readonly xdg: string;
  readonly initial: { readonly runUser: TeardownBaseNode; readonly xdg: TeardownBaseNode };
  readonly next: { readonly runUser: TeardownBaseNode; readonly xdg: TeardownBaseNode };
  readonly armAfterStats: number;
}) => {
  const canonicalRuntimeDir = realpathSync(input.runtimeDir);
  let armed = false;
  let stats = 0;
  const nodes = new Map<string, { uid: number; gid: number; mode: number }>();
  const mkdirCalls: string[] = [];
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const fs: ManagedRuntimeDirFsSeam = {
    realpath: (path) => Effect.succeed(path === input.runtimeDir ? canonicalRuntimeDir : path),
    stat: (path) =>
      Effect.try({
        try: (): ManagedRuntimeDirStat => {
          const state = armed ? input.next : input.initial;
          const node = path === input.runUser ? state.runUser : path === input.xdg ? state.xdg : undefined;
          if (node === undefined) throw missing();
          if (path === input.runUser || path === input.xdg) {
            stats += 1;
            if (!armed && stats >= input.armAfterStats) armed = true;
          }
          if (!node.present) throw missing();
          return {
            isDirectory: true,
            isSymbolicLink: false,
            uid: input.uid,
            gid: node.gid,
            mode: node.mode,
          };
        },
        catch: (cause) => cause,
      }),
    lstat: (path) =>
      Effect.try({
        try: (): ManagedRuntimeDirStat => {
          const node = nodes.get(path);
          if (node === undefined) throw missing();
          return { isDirectory: true, isSymbolicLink: false, uid: node.uid, gid: node.gid, mode: node.mode };
        },
        catch: (cause) => cause,
      }),
    mkdir: (path, options) =>
      Effect.sync(() => {
        mkdirCalls.push(path);
        nodes.set(path, { uid: input.uid, gid: input.uid, mode: options.mode });
      }),
    chmod: (path, mode) =>
      Effect.sync(() => {
        const node = nodes.get(path);
        if (node !== undefined) nodes.set(path, { ...node, mode });
      }),
  };
  return { fs, canonicalRuntimeDir, mkdirCalls, stats: () => stats };
};

const teardownGroupAccount = (uid: number): PrivateGroupHost => {
  const passwd = ["root:x:0:0:root:/root:/bin/bash", `ada:x:${uid}:${uid}:Ada:/home/ada:/bin/bash`].join(
    "\n",
  );
  const group = ["root:x:0:", `ada:x:${uid}:`, "users:x:100:"].join("\n");
  return {
    exists: () => false,
    run: () => undefined,
    readPasswd: () => passwd,
    readGroup: () => group,
  };
};

test("defaultRemoveRuntimeDir keeps the selected fallback dir when another candidate becomes usable", async () => {
  using f = fixture();
  const uid = 1000;
  const runUser = `/run/user/${uid}`;
  const xdg = "/xdg-teardown";
  const accountHost = teardownGroupAccount(uid);
  const base = makeMutableTeardownFs({
    uid,
    runtimeDir: f.runtimeDir,
    runUser,
    xdg,
    armAfterStats: 2,
    initial: {
      runUser: { present: false, gid: uid, mode: 0o40775 },
      xdg: { present: true, gid: uid, mode: 0o40700 },
    },
    next: {
      runUser: { present: true, gid: uid, mode: 0o40775 },
      xdg: { present: true, gid: uid, mode: 0o40700 },
    },
  });
  const firstPrivate = join(xdg, privateRuntimeDirName(base.canonicalRuntimeDir));
  const preferredPrivate = join(runUser, privateRuntimeDirName(base.canonicalRuntimeDir));
  const unshareXdg: Array<string | undefined> = [];
  const paused: string[] = [];
  const removed: string[] = [];

  await defaultRemoveRuntimeDir(f.runtimeDir, {
    hostEnv: { XDG_RUNTIME_DIR: xdg, HOME: "/home/fixture" },
    runtimeDirSeams: { fs: base.fs, getuid: () => uid, accountHost },
    terminate: async () => undefined,
    unshareRm: async (_command, _args, env) => {
      unshareXdg.push(env?.XDG_RUNTIME_DIR);
    },
    terminatePause: async (dir) => {
      paused.push(dir);
    },
    removePrivateRuntimeDir: async (dir) => {
      removed.push(dir);
    },
  });

  // Selection (2 candidate stats), each preparation's base revalidation (2), and cleanup (1).
  expect(base.stats()).toBe(5);
  expect(base.mkdirCalls).toEqual([firstPrivate]);
  expect(unshareXdg).toEqual([firstPrivate, firstPrivate]);
  expect(paused).toEqual([firstPrivate]);
  expect(removed).toEqual([firstPrivate]);
  // The candidates did change: a fresh resolution would now choose /run/user/<uid>.
  expect(
    await Effect.runPromise(
      resolveManagedRuntimeBase(f.runtimeDir, {
        fs: base.fs,
        getuid: () => uid,
        env: { XDG_RUNTIME_DIR: xdg },
        accountHost,
      }),
    ),
  ).toMatchObject({ privateRuntimeDir: preferredPrivate });
});

test("defaultRemoveRuntimeDir fails closed when the selected base turns shared-group-writable", async () => {
  using f = fixture();
  const uid = 1000;
  const runUser = `/run/user/${uid}`;
  const xdg = "/xdg-teardown";
  const accountHost = teardownGroupAccount(uid);
  const base = makeMutableTeardownFs({
    uid,
    runtimeDir: f.runtimeDir,
    runUser,
    xdg,
    armAfterStats: 1,
    initial: {
      runUser: { present: true, gid: uid, mode: 0o40775 },
      xdg: { present: false, gid: uid, mode: 0o40700 },
    },
    next: {
      runUser: { present: true, gid: 100, mode: 0o40775 },
      xdg: { present: true, gid: uid, mode: 0o40700 },
    },
  });
  const unshareCalls: string[] = [];
  const paused: string[] = [];
  const removed: string[] = [];

  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    hostEnv: { XDG_RUNTIME_DIR: xdg, HOME: "/home/fixture" },
    runtimeDirSeams: { fs: base.fs, getuid: () => uid, accountHost },
    terminate: async () => undefined,
    unshareRm: async () => {
      unshareCalls.push("unshare");
    },
    terminatePause: async (dir) => {
      paused.push(dir);
    },
    removePrivateRuntimeDir: async (dir) => {
      removed.push(dir);
    },
  }).catch((cause: unknown) => cause);

  expect(error).toMatchObject({
    _tag: "ProviderUnavailableError",
    details: {
      prerequisite: "xdg-runtime-dir",
      candidates: [{ path: runUser, reason: "shared-group-writable", mode: "0775" }],
    },
  });
  expect(base.stats()).toBe(2);
  expect(base.mkdirCalls).toEqual([]);
  expect(unshareCalls).toEqual([]);
  expect(paused).toEqual([]);
  expect(removed).toEqual([]);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

test("purge prepares private XDG for each unshare and removes only that session directory after the runtime", async () => {
  using f = fixture();
  const foreignDir = join(f.root, "session", "lando-ffffffffffffffff");
  mkdirSync(foreignDir, { recursive: true });
  let prepared = 0;
  const targets: string[] = [];
  const paused: string[] = [];
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    hostEnv: { HOME: "/home/fixture", CONTAINER_HOST: "unix:///hostile.sock", LANG: "C" },
    resolvePrivateRuntimeDir: async () => f.privateDir,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      mkdirSync(f.privateDir, { recursive: true, mode: 0o700 });
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async (_command, args, env) => {
      expect(existsSync(f.privateDir)).toBe(true);
      expect(env?.XDG_RUNTIME_DIR).toBe(f.privateDir);
      expect(env?.HOME).toBe("/home/fixture");
      expect(env?.CONTAINER_HOST).toBeUndefined();
      const target = args.at(-1);
      if (target === undefined) throw new Error("missing unshare target");
      targets.push(target);
    },
    terminatePause: async (path) => {
      expect(existsSync(f.runtimeDir)).toBe(false);
      expect(existsSync(path)).toBe(true);
      paused.push(path);
    },
  });
  expect(prepared).toBe(2);
  expect(targets).toEqual([join(f.runtimeDir, "storage"), f.runtimeDir]);
  expect(paused).toEqual([f.privateDir]);
  expect(existsSync(f.privateDir)).toBe(false);
  expect(existsSync(foreignDir)).toBe(true);
});

test("purge refuses a managed unshare when the private runtime directory cannot be prepared", async () => {
  using f = fixture();
  const failure = runtimeBaseUnavailableError();
  let spawned = false;
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw failure;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("must preserve pause when purge has not happened");
    },
  }).catch((cause: unknown) => cause);
  expect(error).toBe(failure);
  expect(spawned).toBe(false);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

test.each(["absent", "empty", "absent-with-service-log"] as const)(
  "purge removes runtime with podman when storage is %s without preparing private dir or spawning unshare",
  async (dirState) => {
    using f = fixture({ populateStorage: false });
    if (dirState === "empty") {
      mkdirSync(join(f.runtimeDir, "storage"));
    } else if (dirState === "absent-with-service-log") {
      mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
      writeFileSync(join(f.runtimeDir, "run", "service.log"), "setup failed\n");
    }
    let prepared = 0;
    let spawned = false;
    await defaultRemoveRuntimeDir(f.runtimeDir, {
      resolvePrivateRuntimeDir: async () => undefined,
      preparePrivateRuntimeDir: async () => {
        prepared += 1;
        return f.privateDir;
      },
      terminate: async () => undefined,
      unshareRm: async () => {
        spawned = true;
      },
      terminatePause: async () => {
        throw new Error("no private runtime dir should be terminated when none was prepared");
      },
    });
    expect(prepared).toBe(0);
    expect(spawned).toBe(false);
    expect(existsSync(f.runtimeDir)).toBe(false);
  },
);

test("purge still fails closed when storage is absent and removeTree leaves runtime behind", async () => {
  using f = fixture({ populateStorage: false });
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw new Error("must not prepare private runtime dir when storage is absent");
    },
    terminate: async () => undefined,
    removeTree: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    terminatePause: async () => {},
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRuntimeDirError);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

const lstatExists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

test("purge still refuses when storage is an uninspectable non-symlink file and private runtime dir cannot be prepared", async () => {
  using f = fixture({ populateStorage: false });
  writeFileSync(join(f.runtimeDir, "storage"), "not a directory");
  const failure = runtimeBaseUnavailableError();
  let spawned = false;
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw failure;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("must preserve pause when purge has not happened");
    },
  }).catch((cause: unknown) => cause);
  expect(error).toBe(failure);
  expect(spawned).toBe(false);
  expect(existsSync(f.runtimeDir)).toBe(true);
});

const symlinkRuntimeFixture = (options: { readonly dangling?: boolean } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "lando-purge-symlink-runtime-"));
  const externalRuntime = join(root, options.dangling ? "missing-external-runtime" : "external-runtime");
  const runtimeDir = join(root, "data", "runtime");
  const privateDir = join(root, "session", "lando-0123456789abcdef");
  if (!options.dangling) {
    mkdirSync(join(externalRuntime, "bin"), { recursive: true });
    writeFileSync(join(externalRuntime, "bin", "podman"), "external-podman");
    mkdirSync(join(externalRuntime, "storage"), { recursive: true });
    writeFileSync(join(externalRuntime, "storage", "storage.lock"), "external-lock");
  }
  mkdirSync(join(root, "data"), { recursive: true });
  symlinkSync(externalRuntime, runtimeDir);
  return {
    root,
    externalRuntime,
    runtimeDir,
    privateDir,
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

test("purge refuses a non-dangling runtime/ symlink before touching link or target and runs no unshare", async () => {
  using f = symlinkRuntimeFixture();
  mkdirSync(f.privateDir, { recursive: true, mode: 0o700 });

  let prepared = 0;
  let spawned = false;
  const terminated: string[] = [];
  const paused: string[] = [];
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => f.privateDir,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async (dir) => {
      terminated.push(dir);
    },
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async (dir) => {
      paused.push(dir);
    },
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRelocatedStorageError);
  expect(error).toMatchObject({
    _tag: "UninstallRelocatedStorageError",
    entry: "runtime",
    link: f.runtimeDir,
    target: f.externalRuntime,
    dataRoot: join(f.root, "data"),
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(terminated).toEqual([]);
  expect(paused).toEqual([]);
  expect(lstatExists(f.runtimeDir)).toBe(true);
  expect(existsSync(join(f.externalRuntime, "bin", "podman"))).toBe(true);
  expect(existsSync(join(f.externalRuntime, "storage", "storage.lock"))).toBe(true);
});

test("purge unlinks a dangling runtime/ symlink cleanly without preparing private dir or spawning unshare", async () => {
  using f = symlinkRuntimeFixture({ dangling: true });
  let prepared = 0;
  let spawned = false;
  expect(lstatExists(f.runtimeDir)).toBe(true);
  expect(existsSync(f.runtimeDir)).toBe(false);
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("no private runtime dir should be terminated when none was resolved");
    },
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(lstatExists(f.runtimeDir)).toBe(false);
});

test("purge fails closed when unlinking a dangling runtime/ symlink leaves the link behind", async () => {
  using f = symlinkRuntimeFixture({ dangling: true });
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      throw new Error("must not prepare private runtime dir for a dangling runtime link");
    },
    terminate: async () => undefined,
    removeTree: async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
    terminatePause: async () => {},
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRuntimeDirError);
  expect((error as UninstallRuntimeDirError).path).toBe(f.runtimeDir);
  expect((error as UninstallRuntimeDirError).remediation).not.toContain("unshare rm");
  expect(lstatExists(f.runtimeDir)).toBe(true);
});

test("purge refuses a non-dangling storage/ symlink with link and target intact and no unshare", async () => {
  using f = fixture({ populateStorage: false });
  const relocatedStorage = join(f.root, "data", "relocated-storage");
  mkdirSync(relocatedStorage, { recursive: true });
  writeFileSync(join(relocatedStorage, "storage.lock"), "relocated-lock");
  symlinkSync(relocatedStorage, join(f.runtimeDir, "storage"));

  let prepared = 0;
  let spawned = false;
  const error = await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {},
  }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(UninstallRelocatedStorageError);
  expect(error).toMatchObject({
    _tag: "UninstallRelocatedStorageError",
    entry: "storage",
    link: join(f.runtimeDir, "storage"),
    target: relocatedStorage,
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(lstatExists(f.runtimeDir)).toBe(true);
  expect(lstatExists(join(f.runtimeDir, "storage"))).toBe(true);
  expect(existsSync(join(relocatedStorage, "storage.lock"))).toBe(true);
});

test("purge removes runtime/ with a dangling storage symlink without running unshare", async () => {
  using f = fixture({ populateStorage: false });
  const missingStorage = join(f.root, "missing-external-storage");
  symlinkSync(missingStorage, join(f.runtimeDir, "storage"));

  let prepared = 0;
  let spawned = false;
  await defaultRemoveRuntimeDir(f.runtimeDir, {
    resolvePrivateRuntimeDir: async () => undefined,
    preparePrivateRuntimeDir: async () => {
      prepared += 1;
      return f.privateDir;
    },
    terminate: async () => undefined,
    unshareRm: async () => {
      spawned = true;
    },
    terminatePause: async () => {
      throw new Error("no private runtime dir should be terminated when none was prepared");
    },
  });
  expect(prepared).toBe(0);
  expect(spawned).toBe(false);
  expect(lstatExists(f.runtimeDir)).toBe(false);
  expect(lstatExists(join(f.runtimeDir, "storage"))).toBe(false);
});
