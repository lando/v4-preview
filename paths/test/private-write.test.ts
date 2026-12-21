import { describe, expect, test } from "bun:test";
import { lstatSync, symlinkSync } from "node:fs";
import { chmod, lstat as fsLstat, mkdir, readdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import {
  PRIVATE_WRITE_REFUSAL_REASONS,
  type PrivateWriteLstat,
  type PrivateWriteStat,
  ancestryWriteRefusal,
  ancestryWriteRefusalSync,
  displayablePath,
  ensurePrivateDirectoryChain,
  freezePrivateWritePath,
  privateWriteRemedy,
  walkPrivateAncestry,
  walkPrivateAncestrySync,
  writeAccessVerdict,
} from "@lando/paths/private-write";

import { safeTempBase } from "@lando/paths/testing";

import { localHost, unprovenHost } from "./private-group-host.ts";

describe("writeAccessVerdict", () => {
  test("accepts owner-only write without consulting the account database for number and bigint", () => {
    const host: PrivateGroupHost = {
      exists: () => {
        throw new Error("must not consult");
      },
      run: () => undefined,
      readPasswd: () => undefined,
      readGroup: () => undefined,
    };
    expect(writeAccessVerdict(0o755, [1002], 100, host)).toEqual({ private: true });
    expect(writeAccessVerdict(0o644n, [1002], 100n, host)).toEqual({ private: true });
  });

  test("accepts group-write only through a candidate owner's private group", () => {
    expect(writeAccessVerdict(0o775, [1000], 1000, localHost())).toEqual({ private: true });
    expect(writeAccessVerdict(0o664, [1000], 1000, localHost())).toEqual({ private: true });
    expect(writeAccessVerdict(0o775n, [1000], 1000n, localHost())).toEqual({ private: true });
    expect(writeAccessVerdict(0o664n, [1000], 1000n, localHost())).toEqual({ private: true });
  });

  test("refuses group-write by a shared group with that reason", () => {
    expect(writeAccessVerdict(0o775, [1002], 100, localHost())).toEqual({
      private: false,
      reason: "shared-group-writable",
    });
    expect(writeAccessVerdict(0o775, [1000], 1001, localHost())).toEqual({
      private: false,
      reason: "shared-group-writable",
    });
  });

  test("refuses group-write when the group cannot be proven private", () => {
    expect(writeAccessVerdict(0o775, [1000], 1000, unprovenHost())).toEqual({
      private: false,
      reason: "group-unproven",
    });
    expect(writeAccessVerdict(0o775, [4242], 100, localHost())).toEqual({
      private: false,
      reason: "group-unproven",
    });
  });

  test("proves a group private to either a root owner or the caller", () => {
    expect(writeAccessVerdict(0o775, [0, 1000], 1000, localHost())).toEqual({ private: true });
    expect(writeAccessVerdict(0o775, [0, 1000], 0, localHost())).toEqual({ private: true });
    expect(writeAccessVerdict(0o775, [0, 1000], 100, localHost())).toEqual({
      private: false,
      reason: "shared-group-writable",
    });
    expect(writeAccessVerdict(0o775, [0], 1000, localHost())).toEqual({
      private: false,
      reason: "shared-group-writable",
    });
  });

  test("prefers a proven shared group over an unproven candidate", () => {
    expect(writeAccessVerdict(0o775, [1002, 4242], 100, localHost())).toEqual({
      private: false,
      reason: "shared-group-writable",
    });
  });

  test("fails closed on a fractional mode instead of throwing", () => {
    expect(writeAccessVerdict(0o775 + 0.5, [1000], 1000, localHost()).private).toBe(false);
  });

  test("never accepts world-write, even with the sticky bit", () => {
    expect(writeAccessVerdict(0o777, [1000], 1000, localHost())).toEqual({
      private: false,
      reason: "world-writable",
    });
    expect(writeAccessVerdict(0o666, [1000], 1000, localHost())).toEqual({
      private: false,
      reason: "world-writable",
    });
    expect(writeAccessVerdict(0o1777, [1000], 1000, localHost())).toEqual({
      private: false,
      reason: "world-writable",
    });
    expect(writeAccessVerdict(0o1777n, [1000], 1000n, localHost())).toEqual({
      private: false,
      reason: "world-writable",
    });
  });
});

type FakeEntry = {
  readonly mode: number | bigint;
  readonly uid: number | bigint;
  readonly gid: number | bigint;
  readonly directory?: boolean;
  readonly symlink?: boolean;
};

const errno = (code: string): Error => Object.assign(new Error(code), { code });

const treeLstat =
  (tree: Readonly<Record<string, FakeEntry | Error | undefined>>): ((path: string) => PrivateWriteStat) =>
  (path) => {
    const entry = tree[path];
    if (entry === undefined) throw errno("ENOENT");
    if (entry instanceof Error) throw entry;
    const stat: PrivateWriteStat = {
      mode: entry.mode,
      uid: entry.uid,
      gid: entry.gid,
      isDirectory: () => entry.directory !== false && entry.symlink !== true,
      isSymbolicLink: () => entry.symlink === true,
    };
    return stat;
  };

const treeReadlink =
  (targets: Readonly<Record<string, string>>): ((path: string) => string) =>
  (path) => {
    const target = targets[path];
    if (target === undefined) throw errno("ENOENT");
    return target;
  };

type WalkerMode = "async" | "sync";

type TestAncestryOptions = {
  readonly user: number;
  readonly lstat: (path: string) => PrivateWriteStat;
  readonly readlink?: (path: string) => string | Buffer;
  readonly host?: PrivateGroupHost;
};

const refusalFor = (mode: WalkerMode, start: string, options: TestAncestryOptions) =>
  mode === "async" ? ancestryWriteRefusal(start, options) : ancestryWriteRefusalSync(start, options);

const walkFor = (mode: WalkerMode, path: string, options: TestAncestryOptions) =>
  mode === "async" ? walkPrivateAncestry(path, options) : walkPrivateAncestrySync(path, options);

const temp = safeTempBase();

const realHost = (state: "private" | "shared"): PrivateGroupHost => {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const name = uid === 0 ? "root" : `user${uid}`;
  const passwd = `${name}:x:${uid}:${gid}:User:/home/${name}:/bin/bash`;
  const group = state === "private" ? `${name}:x:${gid}:` : `shared:x:${gid}:alice`;
  return {
    exists: () => false,
    run: () => undefined,
    readPasswd: () => passwd,
    readGroup: () => group,
  };
};

const homeTree = (): Record<string, FakeEntry | Error | undefined> => ({
  "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
  "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
  "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
  "/home/ada/cache": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
});

describe.each(["async", "sync"] as const)("ancestryWriteRefusal (%s)", (mode) => {
  test("accepts directories owned by root or the user with private number and bigint stats", async () => {
    const tree = homeTree();
    tree["/home/ada/cache"] = { mode: 0o700n, uid: 1000n, gid: 1000n, directory: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("accepts a sticky ancestor even when it is world-writable and refuses it without sticky", async () => {
    const sticky = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/tmp": { mode: 0o1777, uid: 0, gid: 0, directory: true },
      "/tmp/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/tmp/ada", { user: 1000, lstat: treeLstat(sticky), host: localHost() }),
    ).toBeUndefined();

    const shared = { ...sticky, "/tmp": { mode: 0o777, uid: 0, gid: 0, directory: true } };
    expect(
      await refusalFor(mode, "/tmp/ada", { user: 1000, lstat: treeLstat(shared), host: localHost() }),
    ).toEqual({ reason: "world-writable", path: "/tmp", mode: 0o777, uid: 0, gid: 0 });
  });

  test("refuses the first shared-group-writable ancestor from the leaf up with its path and mode", async () => {
    const tree = homeTree();
    tree["/home/ada"] = { mode: 0o775, uid: 1000, gid: 100, directory: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ reason: "shared-group-writable", path: "/home/ada", mode: 0o775, uid: 1000, gid: 100 });
  });

  test("refuses an ancestor whose group-write cannot be proven private", async () => {
    const tree = homeTree();
    tree["/home/ada"] = { mode: 0o775, uid: 1000, gid: 1000, directory: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: unprovenHost(),
      }),
    ).toEqual({ reason: "group-unproven", path: "/home/ada", mode: 0o775, uid: 1000, gid: 1000 });
  });

  test("accepts a root-owned ancestor writable through root's or the caller's private group", async () => {
    const rootGroup = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/srv": { mode: 0o775, uid: 0, gid: 0, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/srv/data", { user: 1000, lstat: treeLstat(rootGroup), host: localHost() }),
    ).toBeUndefined();

    const callerGroup = {
      ...rootGroup,
      "/srv": { mode: 0o775, uid: 0, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/srv/data", {
        user: 1000,
        lstat: treeLstat(callerGroup),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("refuses a foreign owner", async () => {
    const tree = {
      ...homeTree(),
      "/home/other": { mode: 0o700, uid: 1001, gid: 1001, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/other", { user: 1000, lstat: treeLstat(tree), host: localHost() }),
    ).toEqual({ reason: "foreign-owner", path: "/home/other", mode: 0o700, uid: 1001, gid: 1001 });
  });

  test("accepts a user-owned symlink whose target ancestry is trusted", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/cache": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/srv": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/cache": "/srv/data" }),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("refuses a symlink whose target ancestry is shared-group writable with the target path", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/cache": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/srv": { mode: 0o775, uid: 0, gid: 100, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/cache": "/srv/data" }),
        host: localHost(),
      }),
    ).toEqual({ reason: "shared-group-writable", path: "/srv", mode: 0o775, uid: 0, gid: 100 });
  });

  test("refuses a foreign-owned symlink", async () => {
    const tree = homeTree();
    tree["/home/ada/cache"] = { mode: 0o777, uid: 1001, gid: 1001, symlink: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/cache": "/home/ada" }),
        host: localHost(),
      }),
    ).toEqual({ reason: "foreign-owner", path: "/home/ada/cache", uid: 1001, gid: 1001 });
  });

  test("refuses a symlink in a shared-writable directory via that directory", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/shared": { mode: 0o775, uid: 1000, gid: 100, directory: true },
      "/home/ada/shared/link": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/srv": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/shared/link", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/shared/link": "/srv/data" }),
        host: localHost(),
      }),
    ).toEqual({
      reason: "shared-group-writable",
      path: "/home/ada/shared",
      mode: 0o775,
      uid: 1000,
      gid: 100,
    });
  });

  test("keeps symlinked homes and symlinked ~/.local working", async () => {
    const symlinkedHome = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/home/ada/.cache": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/real": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/real/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/real/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/.cache", {
        user: 1000,
        lstat: treeLstat(symlinkedHome),
        readlink: treeReadlink({ "/home/ada": "/real/home/ada" }),
        host: localHost(),
      }),
    ).toBeUndefined();

    const symlinkedLocal = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/.local": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/mnt": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/mnt/local": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/mnt/local/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/.local/share", {
        user: 1000,
        lstat: treeLstat(symlinkedLocal),
        readlink: treeReadlink({ "/home/ada/.local": "/mnt/local/ada" }),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("accepts a two-hop symlink chain when every hop and parent is trusted", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/a": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/home/ada/trusted": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/trusted/b": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/srv": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/a", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({
          "/home/ada/a": "/home/ada/trusted/b",
          "/home/ada/trusted/b": "/srv/data",
        }),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("refuses a two-hop symlink chain when the middle link's directory is shared-group writable", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/a": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/home/ada/shared": { mode: 0o775, uid: 1000, gid: 100, directory: true },
      "/home/ada/shared/b": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/srv": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/srv/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/a", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({
          "/home/ada/a": "/home/ada/shared/b",
          "/home/ada/shared/b": "/srv/data",
        }),
        host: localHost(),
      }),
    ).toEqual({
      reason: "shared-group-writable",
      path: "/home/ada/shared",
      mode: 0o775,
      uid: 1000,
      gid: 100,
    });
  });

  test("resolves relative symlink targets against the link directory", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/a": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/home/shared": { mode: 0o775, uid: 1000, gid: 100, directory: true },
      "/home/shared/data": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/a", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/a": "../shared/data" }),
        host: localHost(),
      }),
    ).toEqual({
      reason: "shared-group-writable",
      path: "/home/shared",
      mode: 0o775,
      uid: 1000,
      gid: 100,
    });

    const safe = {
      ...tree,
      "/home/shared": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/a", {
        user: 1000,
        lstat: treeLstat(safe),
        readlink: treeReadlink({ "/home/ada/a": "../shared/data" }),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test("refuses a symlink cycle and bounds a long symlink chain", async () => {
    const cycleTree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/a": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
      "/home/ada/b": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/a", {
        user: 1000,
        lstat: treeLstat(cycleTree),
        readlink: treeReadlink({ "/home/ada/a": "/home/ada/b", "/home/ada/b": "/home/ada/a" }),
        host: localHost(),
      }),
    ).toEqual({ reason: "symlink", path: "/home/ada/a", uid: 1000, gid: 1000 });

    const chainTree: Record<string, FakeEntry> = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
    };
    const targets: Record<string, string> = {};
    for (let index = 1; index <= 41; index += 1) {
      const path = `/s${index}`;
      chainTree[path] = { mode: 0o777, uid: 1000, gid: 1000, symlink: true };
      targets[path] = `/s${index + 1}`;
    }
    chainTree["/s42"] = { mode: 0o700, uid: 1000, gid: 1000, directory: true };
    expect(
      await refusalFor(mode, "/s1", {
        user: 1000,
        lstat: treeLstat(chainTree),
        readlink: treeReadlink(targets),
        host: localHost(),
      }),
    ).toEqual({ reason: "symlink", path: "/s41", uid: 1000, gid: 1000 });
  });

  test("refuses a non-directory component", async () => {
    const tree = homeTree();
    tree["/home/ada/cache"] = { mode: 0o644, uid: 1000, gid: 1000, directory: false };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ reason: "not-directory", path: "/home/ada/cache", mode: 0o644, uid: 1000, gid: 1000 });
  });

  test("treats a missing component as not a refusal and keeps checking existing ancestors", async () => {
    const tree = homeTree();
    tree["/home/ada/cache"] = undefined;
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toBeUndefined();

    tree["/home/ada"] = { mode: 0o777, uid: 1000, gid: 1000, directory: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ reason: "world-writable", path: "/home/ada", mode: 0o777, uid: 1000, gid: 1000 });
  });

  test("returns unreadable when stat fails for another reason", async () => {
    const tree = homeTree();
    tree["/home/ada/cache"] = errno("EACCES");
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ reason: "unreadable", path: "/home/ada/cache" });
  });

  test("returns the deepest refusal when both an ancestor and its child are refused", async () => {
    const tree = homeTree();
    tree["/home/ada"] = { mode: 0o777, uid: 1000, gid: 1000, directory: true };
    tree["/home/ada/cache"] = { mode: 0o777, uid: 1000, gid: 1000, directory: true };
    expect(
      await refusalFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ reason: "world-writable", path: "/home/ada/cache", mode: 0o777, uid: 1000, gid: 1000 });
  });

  test("accepts a user-owned dangling symlink and stops at its missing target", async () => {
    const tree = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/link": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
    };
    expect(
      await refusalFor(mode, "/home/ada/link", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/link": "../missing" }),
        host: localHost(),
      }),
    ).toBeUndefined();
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("resolves relative symlink hops against the physical link directory like the kernel", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-write-"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const base = join(root, "B");
    try {
      await mkdir(join(base, "a"), { recursive: true, mode: 0o700 });
      await mkdir(join(base, "x", "y"), { recursive: true, mode: 0o700 });
      await mkdir(join(base, "x", "z", "deeper"), { recursive: true, mode: 0o700 });
      for (const dir of [
        base,
        join(base, "a"),
        join(base, "x"),
        join(base, "x", "y"),
        join(base, "x", "z"),
        join(base, "x", "z", "deeper"),
      ])
        await chmod(dir, 0o700);
      await symlink("../x/y", join(base, "a", "link1"));
      await symlink("../z/deeper", join(base, "x", "y", "link2"));

      await chmod(join(base, "x", "z"), 0o777);
      expect(
        await refusalFor(mode, join(base, "a", "link1", "link2"), {
          user: uid,
          lstat: lstatSync,
          host: realHost("shared"),
        }),
      ).toEqual({
        reason: "world-writable",
        path: join(base, "x", "z"),
        mode: 0o777,
        uid,
        gid,
      });

      await chmod(join(base, "x", "z"), 0o700);
      expect(
        await refusalFor(mode, join(base, "a", "link1", "link2"), {
          user: uid,
          lstat: lstatSync,
          host: realHost("private"),
        }),
      ).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("refuses an absolute symlink target into a shared-group-writable directory", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-write-"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const target = join(root, "shared");
    const link = join(root, "link");
    try {
      await mkdir(target, { mode: 0o700 });
      await chmod(target, 0o775);
      await symlink(target, link);
      expect(
        await refusalFor(mode, link, {
          user: uid,
          lstat: lstatSync,
          host: realHost("shared"),
        }),
      ).toEqual({
        reason: "shared-group-writable",
        path: target,
        mode: 0o775,
        uid,
        gid,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("resolves .. after a symlink against the physical directory", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-write-"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const elsewhere = join(root, "elsewhere");
    try {
      await mkdir(join(elsewhere, "x"), { recursive: true, mode: 0o700 });
      await mkdir(join(elsewhere, "data"), { recursive: true, mode: 0o700 });
      for (const dir of [root, elsewhere, join(elsewhere, "x"), join(elsewhere, "data")])
        await chmod(dir, 0o700);
      await symlink(join(elsewhere, "x"), join(root, "link"), "dir");
      const spelled = `${root}/link/../data`;
      expect(
        await refusalFor(mode, spelled, { user: uid, lstat: lstatSync, host: realHost("private") }),
      ).toBeUndefined();
      await chmod(elsewhere, 0o777);
      expect(
        await refusalFor(mode, spelled, { user: uid, lstat: lstatSync, host: realHost("shared") }),
      ).toEqual({ reason: "world-writable", path: elsewhere, mode: 0o777, uid, gid });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("resolves a relative start against the current working directory", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-write-"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const data = join(root, "data");
    const previous = process.cwd();
    try {
      await mkdir(data, { mode: 0o700 });
      await chmod(data, 0o777);
      process.chdir(root);
      expect(
        await refusalFor(mode, "data", { user: uid, lstat: lstatSync, host: realHost("shared") }),
      ).toEqual({ reason: "world-writable", path: data, mode: 0o777, uid, gid });
      await chmod(data, 0o700);
      expect(
        await refusalFor(mode, "data", { user: uid, lstat: lstatSync, host: realHost("private") }),
      ).toBeUndefined();
    } finally {
      process.chdir(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("refuses a symlink target with invalid UTF-8 bytes as symlink", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-write-"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const link = join(root, "bad-link");
    try {
      await chmod(root, 0o700);
      symlinkSync(Buffer.from([0x2e, 0x2e, 0x2f, 0xff]), link);
      expect(
        await refusalFor(mode, link, { user: uid, lstat: lstatSync, host: realHost("private") }),
      ).toEqual({ reason: "symlink", path: link, uid, gid });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe.each(["async", "sync"] as const)("walkPrivateAncestry results (%s)", (mode) => {
  test("reports complete, absent and refused states with physical prefixes and remaining components", async () => {
    const tree = homeTree();
    expect(
      await walkFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ status: "complete", path: "/home/ada/cache" });

    tree["/home/ada/cache"] = undefined;
    expect(
      await walkFor(mode, "/home/ada/cache/sub/leaf", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ status: "absent", path: "/home/ada", remaining: ["cache", "sub", "leaf"] });

    tree["/home/ada/cache"] = { mode: 0o777, uid: 1000, gid: 1000, directory: true };
    expect(
      await walkFor(mode, "/home/ada/cache", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({
      status: "refused",
      refusal: { reason: "world-writable", path: "/home/ada/cache", mode: 0o777, uid: 1000, gid: 1000 },
    });
  });

  test("reports a dangling symlink target as absent from its physical parent", async () => {
    const tree: Record<string, FakeEntry | Error | undefined> = {
      "/": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home": { mode: 0o755, uid: 0, gid: 0, directory: true },
      "/home/ada": { mode: 0o700, uid: 1000, gid: 1000, directory: true },
      "/home/ada/link": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
    };
    expect(
      await walkFor(mode, "/home/ada/link", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/link": "../missing" }),
        host: localHost(),
      }),
    ).toEqual({ status: "absent", path: "/home", remaining: ["missing"] });
  });

  test("refuses resolution into procfs through a path or symlink target", async () => {
    const tree = {
      ...homeTree(),
      "/proc": { mode: 0o555, uid: 0, gid: 0, directory: true },
      "/proc/self": { mode: 0o555, uid: 0, gid: 0, directory: true },
      "/home/ada/link": { mode: 0o777, uid: 1000, gid: 1000, symlink: true },
    };
    expect(
      await walkFor(mode, "/proc/self/fd", {
        user: 1000,
        lstat: treeLstat(tree),
        host: localHost(),
      }),
    ).toEqual({ status: "refused", refusal: { reason: "symlink", path: "/proc" } });
    expect(
      await walkFor(mode, "/home/ada/link", {
        user: 1000,
        lstat: treeLstat(tree),
        readlink: treeReadlink({ "/home/ada/link": "/proc/self" }),
        host: localHost(),
      }),
    ).toEqual({ status: "refused", refusal: { reason: "symlink", path: "/proc" } });
  });

  test("freezes relative spellings against the current directory without collapsing dots", () => {
    expect(freezePrivateWritePath("/tmp/a/../b")).toBe("/tmp/a/../b");
    expect(freezePrivateWritePath("a/../b")).toBe(`${process.cwd()}/a/../b`);
  });
});

describe("ensurePrivateDirectoryChain", () => {
  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("creates missing components one by one and returns the frozen spelling", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-chain-"));
    const previous = process.cwd();
    const uid = process.getuid?.() ?? 0;
    try {
      process.chdir(root);
      const result = await ensurePrivateDirectoryChain("data/sub/leaf", {
        user: uid,
        mode: 0o755,
        finalMode: 0o700,
        lstat: lstatSync,
        host: realHost("private"),
      });
      expect(result).toBe(`${root}/data/sub/leaf`);
      expect((await fsLstat(join(root, "data"))).mode & 0o777).toBe(0o755);
      expect((await fsLstat(join(root, "data", "sub"))).mode & 0o777).toBe(0o755);
      expect((await fsLstat(join(root, "data", "sub", "leaf"))).mode & 0o777).toBe(0o700);
    } finally {
      process.chdir(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("refuses an existing final directory whose mode is not the required exact mode", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-chain-"));
    const target = join(root, "data");
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    try {
      await mkdir(target, { mode: 0o700 });
      await chmod(target, 0o755);
      expect(
        await ensurePrivateDirectoryChain(target, {
          user: uid,
          mode: 0o700,
          finalMode: 0o700,
          lstat: lstatSync,
          host: realHost("private"),
        }),
      ).toEqual({ reason: "insecure-mode", path: target, mode: 0o755, uid, gid });
      expect((await fsLstat(target)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("refuses a symlink that appears between the walk and mkdir without creating beneath it", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-chain-"));
    const target = join(root, "data");
    const elsewhere = join(root, "elsewhere");
    const uid = process.getuid?.() ?? 0;
    try {
      await mkdir(elsewhere, { mode: 0o700 });
      await chmod(root, 0o1777);
      const result = await ensurePrivateDirectoryChain(target, {
        user: uid,
        mode: 0o700,
        lstat: lstatSync,
        host: realHost("private"),
        beforeMkdir: async (path) => {
          if (path === target) await symlink(elsewhere, target, "dir");
        },
      });
      expect(result).toMatchObject({ reason: "symlink", path: target });
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await chmod(root, 0o700).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("refuses a foreign-owned directory winner between the walk and mkdir", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-chain-"));
    const target = join(root, "data");
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    let created = false;
    try {
      await chmod(root, 0o1777);
      const lstatSeam: PrivateWriteLstat = async (path) =>
        created && path === target
          ? {
              mode: 0o700,
              uid: uid + 1,
              gid,
              isDirectory: () => true,
              isSymbolicLink: () => false,
            }
          : fsLstat(path);
      const result = await ensurePrivateDirectoryChain(target, {
        user: uid,
        mode: 0o700,
        lstat: lstatSeam,
        host: realHost("private"),
        beforeMkdir: async (path) => {
          if (path === target) {
            created = true;
            await mkdir(target, { mode: 0o700 });
          }
        },
      });
      expect(result).toEqual({
        reason: "foreign-owner",
        path: target,
        mode: 0o700,
        uid: uid + 1,
        gid,
      });
      expect(await readdir(target)).toEqual([]);
    } finally {
      await chmod(root, 0o700).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(
    process.platform === "win32" || process.getuid?.() === undefined || temp.skipReason !== undefined,
  )("accepts a private directory another creator won before mkdir and continues", async () => {
    const root = await realpath(await temp.mkdtemp("lando-private-chain-"));
    const uid = process.getuid?.() ?? 0;
    let won = false;
    try {
      const result = await ensurePrivateDirectoryChain(join(root, "data", "sub"), {
        user: uid,
        mode: 0o700,
        finalMode: 0o700,
        lstat: lstatSync,
        host: realHost("private"),
        beforeMkdir: async (path) => {
          if (!won && path === join(root, "data")) {
            won = true;
            await mkdir(path, { mode: 0o700 });
          }
        },
      });
      expect(result).toBe(join(root, "data", "sub"));
      expect((await fsLstat(join(root, "data"))).mode & 0o777).toBe(0o700);
      expect((await fsLstat(join(root, "data", "sub"))).mode & 0o777).toBe(0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("surfaces an injected mkdir EACCES as the underlying error instead of an unreadable refusal", async () => {
  const tree = homeTree();
  tree["/home/ada/cache"] = undefined;
  const target = "/home/ada/cache";
  const failure = Object.assign(new Error(`EACCES: permission denied, mkdir '${target}'`), {
    code: "EACCES",
    path: target,
  });
  await expect(
    ensurePrivateDirectoryChain(target, {
      user: 1000,
      mode: 0o700,
      lstat: treeLstat(tree),
      host: localHost(),
      mkdir: () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

test("surfaces an injected mkdir EROFS as the underlying error", async () => {
  const tree = homeTree();
  tree["/home/ada/cache"] = undefined;
  const target = "/home/ada/cache";
  const failure = Object.assign(new Error(`EROFS: read-only file system, mkdir '${target}'`), {
    code: "EROFS",
    path: target,
  });
  await expect(
    ensurePrivateDirectoryChain(target, {
      user: 1000,
      mode: 0o700,
      lstat: treeLstat(tree),
      host: localHost(),
      mkdir: () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

test("surfaces a post-mkdir lstat failure as the underlying error", async () => {
  const tree = homeTree();
  tree["/home/ada/cache"] = undefined;
  const target = "/home/ada/cache";
  const failure = Object.assign(new Error(`EACCES: permission denied, lstat '${target}'`), {
    code: "EACCES",
    path: target,
  });
  let created = false;
  const lstat = (path: string) => {
    if (created && path === target) throw failure;
    return treeLstat(tree)(path);
  };
  await expect(
    ensurePrivateDirectoryChain(target, {
      user: 1000,
      mode: 0o700,
      lstat,
      host: localHost(),
      mkdir: () => {
        created = true;
      },
    }),
  ).rejects.toBe(failure);
});

describe("privateWriteRemedy", () => {
  test("identifies paths that can be displayed and quoted", () => {
    expect(displayablePath("/tmp/ok")).toBe(true);
    expect(displayablePath("/tmp/line\nbreak")).toBe(false);
    expect(displayablePath("")).toBe(false);
  });

  test("quotes paths shell-safely for the copyable chmod commands", () => {
    expect(privateWriteRemedy({ reason: "world-writable", path: "/tmp/shared dir" })).toContain(
      "chmod o-w '/tmp/shared dir'",
    );
    expect(privateWriteRemedy({ reason: "world-writable", path: "/tmp/it's" })).toContain(
      "chmod o-w '/tmp/it'\\''s'",
    );
    expect(privateWriteRemedy({ reason: "shared-group-writable", path: "/tmp/shared" })).toContain(
      "chmod g-w '/tmp/shared'",
    );
  });

  test("explains an unproven group and still gives the group-write command", () => {
    const remedy = privateWriteRemedy({ reason: "group-unproven", path: "/tmp/shared" });
    expect(remedy).toContain("could not prove");
    expect(remedy).toContain("chmod g-w '/tmp/shared'");
  });

  test("names a foreign-owned directory without offering to take it over", () => {
    const remedy = privateWriteRemedy({ reason: "foreign-owner", path: "/tmp/owned by other" });
    expect(remedy).toContain("owned by you or root");
    expect(remedy).not.toContain("chown");
    expect(remedy).toContain("'/tmp/owned by other'");
  });

  test("phrases file targets as files for symlink, not-directory and unreadable refusals", () => {
    expect(privateWriteRemedy({ reason: "symlink", path: "/home/ada/.gitignore", kind: "file" })).toContain(
      "Replace '/home/ada/.gitignore' with a regular file",
    );
    expect(privateWriteRemedy({ reason: "not-directory", path: "/home/ada/key.v1", kind: "file" })).toContain(
      "it is not a regular file",
    );
    expect(privateWriteRemedy({ reason: "unreadable", path: "/home/\nada", kind: "file" })).toContain(
      "reported file",
    );
    expect(privateWriteRemedy({ reason: "symlink", path: "/home/ada/cache" })).toContain(
      "Replace '/home/ada/cache' with a real directory",
    );
  });

  test("omits every copyable command when the path contains control characters", () => {
    const hasControl = (text: string) =>
      [...text].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code < 0x20 || code === 0x7f;
      });
    for (const reason of PRIVATE_WRITE_REFUSAL_REASONS) {
      for (const path of ["/tmp/bad\nrm -rf /", "/tmp/bad\u001b[31m"]) {
        const remedy = privateWriteRemedy({ reason, path });
        expect(remedy).not.toMatch(/chmod|chown/u);
        expect(hasControl(remedy)).toBe(false);
        expect(remedy).not.toContain("bad");
      }
    }
  });
});
