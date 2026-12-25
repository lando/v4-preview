import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import type { PrivateGroupHost } from "@lando/paths/private-group";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";

import { privateRuntimeDirName } from "../src/podman/managed-invocation.ts";
import {
  type ManagedRuntimeDirFsSeam,
  type ManagedRuntimeDirStat,
  resolveManagedRuntimeBase,
  synchronousManagedRuntimeDirFsSeam,
} from "../src/podman/managed-runtime-base.ts";
import {
  type ManagedPauseFsSeam,
  type ManagedPauseProcessSeam,
  managedRuntimeDirForTeardown,
  prepareLaunchedManagedRuntimeDir,
  prepareManagedRuntimeDir,
  prepareManagedRuntimeTeardown,
  resolveManagedRuntimeDir,
  resolveManagedRuntimeTeardown,
  terminateManagedPause,
} from "../src/podman/managed-runtime-dir.ts";

type MemNode =
  | { readonly kind: "dir"; readonly uid: number; readonly gid?: number; readonly mode: number }
  | {
      readonly kind: "file";
      readonly uid: number;
      readonly gid?: number;
      readonly mode: number;
      readonly content: string;
    }
  | {
      readonly kind: "symlink";
      readonly uid: number;
      readonly gid?: number;
      readonly mode: number;
      readonly target: string;
    };

const TEST_UID = 4242;
const groupPasswd = [
  "root:x:0:0:root:/root:/bin/bash",
  `ada:x:${TEST_UID}:${TEST_UID}:Ada:/home/ada:/bin/bash`,
  "grace:x:5000:5000:Grace:/home/grace:/bin/bash",
].join("\n");
const groupDatabase = ["root:x:0:", `ada:x:${TEST_UID}:`, "users:x:100:", "staff:x:50:"].join("\n");

/** A host whose account database proves user-private group 4242 for TEST_UID. */
const privateGroupHost: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => groupPasswd,
  readGroup: () => groupDatabase,
};

/** A host with no account database: group-write is refused as unproven. */
const unprovenGroupHost: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => undefined,
  readGroup: () => undefined,
};

const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });

const normalize = (path: string): string => {
  if (path === "/") return "/";
  return path.replace(/\/+$/u, "") || "/";
};

const privateName = (canonical: string): string => privateRuntimeDirName(canonical);

const makeRuntimeFs = (
  initial: Readonly<Record<string, MemNode>>,
  options: {
    readonly realpathMap?: Readonly<Record<string, string>>;
    readonly realpathFail?: ReadonlySet<string>;
    readonly mkdirUid?: number;
  } = {},
): ManagedRuntimeDirFsSeam & {
  readonly nodes: Map<string, MemNode>;
  readonly chmodCalls: string[];
  readonly mkdirCalls: string[];
} => {
  const nodes = new Map<string, MemNode>(
    Object.entries(initial).map(([path, node]) => [normalize(path), node]),
  );
  const chmodCalls: string[] = [];
  const mkdirCalls: string[] = [];
  const realpathMap = options.realpathMap ?? {};
  const realpathFail = options.realpathFail ?? new Set<string>();
  const mkdirUid = options.mkdirUid ?? 0;

  const resolveSymlink = (path: string, follow: boolean): string => {
    let current = normalize(path);
    if (!follow) return current;
    for (let i = 0; i < 8; i += 1) {
      const node = nodes.get(current);
      if (node === undefined || node.kind !== "symlink") return current;
      current = normalize(node.target.startsWith("/") ? node.target : join(current, "..", node.target));
    }
    return current;
  };

  const readStat = (path: string, follow: boolean): ManagedRuntimeDirStat => {
    const resolved = resolveSymlink(path, follow);
    const node = nodes.get(resolved);
    if (node === undefined) throw missing;
    const direct = nodes.get(normalize(path));
    if (!follow && direct?.kind === "symlink") {
      return {
        isDirectory: false,
        isSymbolicLink: true,
        uid: direct.uid,
        gid: direct.gid ?? direct.uid,
        mode: direct.mode,
      };
    }
    return {
      isDirectory: node.kind === "dir",
      isSymbolicLink: false,
      uid: node.uid,
      gid: node.gid ?? node.uid,
      mode: node.mode,
    };
  };

  return {
    nodes,
    chmodCalls,
    mkdirCalls,
    realpath: (path) =>
      Effect.try({
        try: () => {
          const key = normalize(path);
          if (realpathFail.has(key) || realpathFail.has(path)) throw missing;
          return realpathMap[key] ?? realpathMap[path] ?? resolveSymlink(path, true);
        },
        catch: (cause) => cause,
      }),
    stat: (path) => Effect.try({ try: () => readStat(path, true), catch: (c) => c }),
    lstat: (path) => Effect.try({ try: () => readStat(path, false), catch: (c) => c }),
    readlink: (path) =>
      Effect.try({
        try: () => {
          const node = nodes.get(normalize(path));
          if (node?.kind !== "symlink") throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
          return node.target;
        },
        catch: (cause) => cause,
      }),
    mkdir: (path, options) =>
      Effect.try({
        try: () => {
          const key = normalize(path);
          mkdirCalls.push(key);
          if (!nodes.has(key)) {
            nodes.set(key, { kind: "dir", uid: mkdirUid, mode: options.mode });
          }
        },
        catch: (cause) => cause,
      }),
    chmod: (path, mode) =>
      Effect.try({
        try: () => {
          const key = normalize(path);
          chmodCalls.push(key);
          const node = nodes.get(key);
          if (node === undefined) throw missing;
          if (node.kind === "symlink") throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
          nodes.set(key, { ...node, mode });
        },
        catch: (cause) => cause,
      }),
  };
};

const pauseStatus = (uid: number): string =>
  `Name:\tpause\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;

const makePauseFs = (input: {
  readonly pausePid?: string;
  readonly statusByPid?: Readonly<Record<number, string>>;
  readonly nsSelf?: string;
  readonly nsByPid?: Readonly<Record<number, string>>;
  readonly environByPid?: Readonly<Record<number, string>>;
}): ManagedPauseFsSeam & { readonly unlinked: string[] } => {
  const unlinked: string[] = [];
  const statusByPid = input.statusByPid ?? {};
  const environByPid = input.environByPid ?? {};
  const nsByPid = input.nsByPid ?? {};
  return {
    unlinked,
    readFile: (path) => {
      if (path.endsWith("pause.pid")) {
        return input.pausePid === undefined ? Effect.fail(missing) : Effect.succeed(input.pausePid);
      }
      const statusMatch = path.match(/^\/proc\/(\d+)\/status$/u);
      if (statusMatch?.[1] !== undefined) {
        const body = statusByPid[Number(statusMatch[1])];
        return body === undefined ? Effect.fail(missing) : Effect.succeed(body);
      }
      const environMatch = path.match(/^\/proc\/(\d+)\/environ$/u);
      if (environMatch?.[1] !== undefined) {
        const body = environByPid[Number(environMatch[1])];
        return body === undefined ? Effect.fail(missing) : Effect.succeed(body);
      }
      return Effect.fail(missing);
    },
    unlink: (path) =>
      Effect.sync(() => {
        unlinked.push(path);
      }),
    readlink: (path) => {
      if (path === "/proc/self/ns/user") {
        return input.nsSelf === undefined ? Effect.fail(missing) : Effect.succeed(input.nsSelf);
      }
      const nsMatch = path.match(/^\/proc\/(\d+)\/ns\/user$/u);
      if (nsMatch?.[1] !== undefined) {
        const target = nsByPid[Number(nsMatch[1])];
        return target === undefined ? Effect.fail(missing) : Effect.succeed(target);
      }
      return Effect.fail(missing);
    },
  };
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

describe("resolveManagedRuntimeDir / prepareManagedRuntimeDir", () => {
  const uid = 4242;
  const runtimeDir = "/data/runtime";
  const canonical = "/canonical/runtime";
  const runUser = `/run/user/${uid}`;
  const xdg = "/xdg/runtime";
  const expectedUnderRun = join(runUser, privateName(canonical));
  const expectedUnderXdg = join(xdg, privateName(canonical));

  const baseSeams = (
    fs: ManagedRuntimeDirFsSeam,
    envXdg: string | undefined = xdg,
    accountHost: PrivateGroupHost = privateGroupHost,
  ) => ({
    fs,
    getuid: () => uid,
    env: envXdg === undefined ? {} : { XDG_RUNTIME_DIR: envXdg },
    providerId: "lando" as const,
    accountHost,
  });

  test("prepares the resolved private directory without resolving it again", async () => {
    const privateRuntimeDir = "/session/selected-runtime";
    const fs = makeRuntimeFs({
      [privateRuntimeDir]: { kind: "dir", uid, mode: 0o755 },
    });
    const seams = baseSeams({
      ...fs,
      realpath: () => Effect.die("resolved runtime must not be resolved again"),
      stat: (path) =>
        path === "/session"
          ? Effect.succeed({ isDirectory: true, isSymbolicLink: false, uid, gid: uid, mode: 0o40700 })
          : Effect.die("resolved runtime must not select another base"),
    });

    const prepared = await run(prepareManagedRuntimeDir(runtimeDir, seams, { privateRuntimeDir }));

    expect(prepared).toBe(privateRuntimeDir);
    expect(fs.nodes.get(privateRuntimeDir)).toEqual({ kind: "dir", uid, mode: 0o700 });
  });

  test("prefers /run/user/<uid>, hashes realpath, creates 0700", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, mode: 0o700 },
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );

    const resolved = await run(resolveManagedRuntimeDir(runtimeDir, baseSeams(fs)));
    expect(resolved).toBe(expectedUnderRun);

    const prepared = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs)));
    expect(prepared).toBe(expectedUnderRun);
    expect(fs.nodes.get(normalize(expectedUnderRun))).toEqual({ kind: "dir", uid, mode: 0o700 });
    expect(fs.chmodCalls).toContain(normalize(expectedUnderRun));
  });

  test("falls back to env XDG_RUNTIME_DIR when /run/user/<uid> is unusable", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );

    const prepared = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs)));
    expect(prepared).toBe(expectedUnderXdg);
  });

  test("realpath failure falls back to resolve(runtimeDir) for the hash key", async () => {
    const unresolved = "/missing/runtime-dir";
    const fallbackCanonical = resolve(unresolved);
    const fs = makeRuntimeFs(
      { [xdg]: { kind: "dir", uid, mode: 0o700 } },
      { realpathFail: new Set([unresolved, normalize(unresolved)]) },
    );
    const expected = join(xdg, privateName(fallbackCanonical));
    const resolved = await run(resolveManagedRuntimeDir(unresolved, baseSeams(fs)));
    expect(resolved).toBe(expected);
  });

  test("base stat follows symlink; shared-group-writable or foreign-owned base rejected", async () => {
    const linkedTarget = "/real/xdg";
    const linkedXdg = "/linked/xdg";
    const fsFollow = makeRuntimeFs(
      {
        [linkedTarget]: { kind: "dir", uid, mode: 0o700 },
        [linkedXdg]: { kind: "symlink", uid, mode: 0o777, target: linkedTarget },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    const viaSymlinkBase = await run(resolveManagedRuntimeDir(runtimeDir, baseSeams(fsFollow, linkedXdg)));
    expect(viaSymlinkBase).toBe(join(linkedTarget, privateName(canonical)));
    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fsFollow, linkedXdg)))).toMatchObject({
      base: linkedTarget,
      privateRuntimeDir: join(linkedTarget, privateName(canonical)),
    });

    const fsBad = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid: uid + 1, mode: 0o40700 },
        [xdg]: { kind: "dir", uid, gid: 100, mode: 0o40770 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    expect(await run(resolveManagedRuntimeDir(runtimeDir, baseSeams(fsBad)))).toBeUndefined();
    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fsBad)).pipe(Effect.flip));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [
          { path: runUser, reason: "foreign-owner", mode: "0700" },
          { path: xdg, reason: "shared-group-writable", mode: "0770" },
        ],
      },
    });
    expect(error.message).toContain("private runtime directory base");
    expect(fsBad.chmodCalls).toEqual([]);
  });

  test("accepts a 0775 base owned by the user's proven private group", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: uid, mode: 0o40775 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );

    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, "")))).toEqual({
      base: runUser,
      privateRuntimeDir: expectedUnderRun,
      rejected: [],
    });
    const prepared = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs, "")));
    expect(prepared).toBe(expectedUnderRun);
    expect(fs.nodes.get(normalize(expectedUnderRun))).toEqual({ kind: "dir", uid, mode: 0o700 });
  });

  test("accepts a 0755 base regardless of its group", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: 100, mode: 0o40755 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, "")))).toEqual({
      base: runUser,
      privateRuntimeDir: expectedUnderRun,
      rejected: [],
    });
  });

  test("refuses a 0775 shared-group base with the structured reason", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: 100, mode: 0o40775 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, "")))).toEqual({
      base: undefined,
      privateRuntimeDir: undefined,
      rejected: [{ path: runUser, reason: "shared-group-writable", mode: "0775" }],
    });
    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs, "")).pipe(Effect.flip));
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [{ path: runUser, reason: "shared-group-writable", mode: "0775" }],
      },
    });
    expect(error.remediation).toContain(`chmod g-w '${runUser}'`);
    expect(error.remediation).not.toContain("mode 0700");
    expect(fs.chmodCalls).toEqual([]);
  });

  test("refuses group-write whose private group is unproven", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: uid, mode: 0o40770 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, "", unprovenGroupHost)))).toEqual({
      base: undefined,
      privateRuntimeDir: undefined,
      rejected: [{ path: runUser, reason: "group-unproven", mode: "0770" }],
    });
  });

  test("refuses a 1777 base even with the sticky bit", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: uid, mode: 0o41777 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    expect(await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, "")))).toEqual({
      base: undefined,
      privateRuntimeDir: undefined,
      rejected: [{ path: runUser, reason: "world-writable", mode: "1777" }],
    });
    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs, "")).pipe(Effect.flip));
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [{ path: runUser, reason: "world-writable", mode: "1777" }],
      },
    });
    expect(error.remediation).toContain(`chmod o-w '${runUser}'`);
    expect(error.remediation).not.toContain("mode 0700");
  });

  test("reports every rejected candidate in the error details and remediation", async () => {
    const fs = makeRuntimeFs(
      {
        [runUser]: { kind: "dir", uid, gid: 100, mode: 0o40775 },
        [xdg]: { kind: "dir", uid, gid: 100, mode: 0o41777 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );

    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs)).pipe(Effect.flip));
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [
          { path: runUser, reason: "shared-group-writable", mode: "0775" },
          { path: xdg, reason: "world-writable", mode: "1777" },
        ],
      },
    });
    expect(error.remediation).toContain(`chmod g-w '${runUser}'`);
    expect(error.remediation).toContain(`chmod o-w '${xdg}'`);
    expect(error.remediation).not.toContain("mode 0700");
  });

  test("refuses an existing child with group/other write bits instead of chmod-adopting it", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, gid: uid, mode: 0o700 },
        [expectedUnderXdg]: { kind: "dir", uid, gid: uid, mode: 0o777 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs)).pipe(Effect.flip));

    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      details: {
        prerequisite: "xdg-runtime-dir",
        privateDir: { path: expectedUnderXdg, reason: "not-owner-only", mode: "0777" },
      },
    });
    expect(error.remediation).toContain(expectedUnderXdg);
    expect(error.remediation).toContain("remove it");
    expect(fs.chmodCalls).toEqual([]);
    expect(fs.mkdirCalls).toEqual([]);
    expect(fs.nodes.get(normalize(expectedUnderXdg))).toEqual({ kind: "dir", uid, gid: uid, mode: 0o777 });
  });

  test("tightens an existing user-owned child with only group/other read bits to 0700", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, gid: uid, mode: 0o700 },
        [expectedUnderXdg]: { kind: "dir", uid, gid: 100, mode: 0o755 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );

    const prepared = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs)));

    expect(prepared).toBe(expectedUnderXdg);
    expect(fs.chmodCalls).toContain(normalize(expectedUnderXdg));
    expect(fs.nodes.get(normalize(expectedUnderXdg))).toEqual({ kind: "dir", uid, gid: 100, mode: 0o700 });
  });

  test("rejects a candidate whose ancestry has a shared-group-writable ancestor, naming that path", async () => {
    const sharedAncestor = "/srv/shared";
    const candidate = `${sharedAncestor}/runtime`;
    const fs = makeRuntimeFs(
      {
        "/": { kind: "dir", uid: 0, gid: 0, mode: 0o40755 },
        "/srv": { kind: "dir", uid: 0, gid: 0, mode: 0o40755 },
        [sharedAncestor]: { kind: "dir", uid, gid: 100, mode: 0o40775 },
        [candidate]: { kind: "dir", uid, gid: uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );

    const resolution = await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, candidate)));
    expect(resolution).toEqual({
      base: undefined,
      privateRuntimeDir: undefined,
      rejected: [
        { path: runUser, reason: "missing" },
        { path: sharedAncestor, reason: "shared-group-writable", mode: "0775" },
      ],
    });
    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fs, candidate)).pipe(Effect.flip));
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [
          { path: runUser, reason: "missing" },
          { path: sharedAncestor, reason: "shared-group-writable", mode: "0775" },
        ],
      },
    });
    expect(error.remediation).toContain(`chmod g-w '${sharedAncestor}'`);
    expect(fs.mkdirCalls).toEqual([]);
  });

  test("proves the configured spelling through a symlink whose directory is shared-group-writable", async () => {
    const sharedAncestor = "/ws/shared";
    const link = `${sharedAncestor}/link`;
    const physicalBase = "/ws/safe/real/base";
    const candidate = `${link}/base`;
    const fs = makeRuntimeFs(
      {
        "/": { kind: "dir", uid: 0, gid: 0, mode: 0o40755 },
        "/ws": { kind: "dir", uid: 0, gid: 0, mode: 0o40755 },
        "/ws/shared": { kind: "dir", uid, gid: 100, mode: 0o40775 },
        [link]: { kind: "symlink", uid, gid: uid, mode: 0o777, target: "/ws/safe/real" },
        "/ws/safe": { kind: "dir", uid, gid: 0, mode: 0o40755 },
        "/ws/safe/real": { kind: "dir", uid, gid: uid, mode: 0o40755 },
        [physicalBase]: { kind: "dir", uid, gid: uid, mode: 0o40700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      {
        realpathMap: { [runtimeDir]: canonical, [candidate]: physicalBase },
        mkdirUid: uid,
      },
    );

    const resolution = await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, candidate)));
    expect(resolution).toEqual({
      base: undefined,
      privateRuntimeDir: undefined,
      rejected: [
        { path: runUser, reason: "missing" },
        { path: sharedAncestor, reason: "shared-group-writable", mode: "0775" },
      ],
    });
  });

  test("uses the canonical physical base for the child even when the candidate is spelled link/../base", async () => {
    const rootParent = "/candidate-root";
    const link = `${rootParent}/link`;
    const physicalBase = `${rootParent}/real/base`;
    const candidate = `${link}/../base`;
    const fs = makeRuntimeFs(
      {
        "/": { kind: "dir", uid: 0, gid: 0, mode: 0o40755 },
        [rootParent]: { kind: "dir", uid, gid: uid, mode: 0o40700 },
        "/candidate-root/real": { kind: "dir", uid, gid: uid, mode: 0o40700 },
        "/candidate-root/real/deep": { kind: "dir", uid, gid: uid, mode: 0o40700 },
        [physicalBase]: { kind: "dir", uid, gid: uid, mode: 0o40700 },
        [link]: { kind: "symlink", uid, gid: uid, mode: 0o777, target: `${rootParent}/real/deep` },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical, [candidate]: physicalBase }, mkdirUid: uid },
    );

    const resolution = await run(resolveManagedRuntimeBase(runtimeDir, baseSeams(fs, candidate)));
    expect(resolution.base).toBe(physicalBase);
    expect(resolution.privateRuntimeDir).toBe(`${physicalBase}/${privateName(canonical)}`);
    expect(resolution.privateRuntimeDir?.slice(0, resolution.privateRuntimeDir.lastIndexOf("/"))).toBe(
      resolution.base,
    );
  });

  test("keeps the child private dir at exact owner-only 0700", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [expectedUnderXdg]: { kind: "dir", uid, mode: 0o755 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const chmodStuck = new Set<string>();
    const noChmodFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      chmod: (path) =>
        Effect.sync(() => {
          chmodStuck.add(normalize(path));
        }),
    };

    const error = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(noChmodFs)).pipe(Effect.flip));
    expect(chmodStuck.has(normalize(expectedUnderXdg))).toBe(true);
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        privateDir: { path: expectedUnderXdg, reason: "not-owner-only", mode: "0755" },
      },
    });
    expect(error.remediation).toContain(expectedUnderXdg);
    expect(error.remediation).toContain("0700");
  });

  test("maps a failing chmod to prepare-failed with its cause, not a mode refusal to remove", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [expectedUnderXdg]: { kind: "dir", uid, mode: 0o755 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const failureCause = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const failingChmodFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      chmod: () => Effect.fail(failureCause),
    };

    const error = await run(
      prepareManagedRuntimeDir(runtimeDir, baseSeams(failingChmodFs)).pipe(Effect.flip),
    );

    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        privateDir: { path: expectedUnderXdg, reason: "prepare-failed" },
      },
    });
    expect((error as { readonly cause?: unknown }).cause).toBe(failureCause);
    expect(error.remediation).toContain(expectedUnderXdg);
    expect(error.remediation).not.toContain("remove it");
  });

  test("fails an explicitly absent resolution with its carried candidates without re-resolving", async () => {
    const rejected = [{ path: runUser, reason: "shared-group-writable", mode: "0775" }] as const;
    const dyingFs: ManagedRuntimeDirFsSeam = {
      realpath: () => Effect.die("must not resolve a base again"),
      stat: () => Effect.die("must not resolve a base again"),
      lstat: () => Effect.die("must not inspect a private dir"),
      mkdir: () => Effect.die("must not create a private dir"),
      chmod: () => Effect.die("must not chmod a private dir"),
    };

    const error = await run(
      prepareManagedRuntimeDir(runtimeDir, baseSeams(dyingFs), {
        privateRuntimeDir: undefined,
        rejected,
      }).pipe(Effect.flip),
    );

    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({
      message: "Rootless Podman requires a private runtime directory base for your session.",
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: rejected,
      },
    });
    expect(error.remediation).toContain(`chmod g-w '${runUser}'`);
    expect(error.remediation).not.toContain("mode 0700");
  });

  test("does not chmod foreign-owned private dir or follow private symlink", async () => {
    const foreignPrivate = expectedUnderXdg;
    const fsForeign = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [foreignPrivate]: { kind: "dir", uid: uid + 9, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const errForeign = await run(
      prepareManagedRuntimeDir(runtimeDir, baseSeams(fsForeign)).pipe(Effect.flip),
    );
    expect(errForeign).toBeInstanceOf(ProviderUnavailableError);
    expect(fsForeign.chmodCalls).toEqual([]);

    const evilTarget = "/evil/target";
    const fsLink = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [evilTarget]: { kind: "dir", uid, mode: 0o700 },
        [expectedUnderXdg]: { kind: "symlink", uid, mode: 0o777, target: evilTarget },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const errLink = await run(prepareManagedRuntimeDir(runtimeDir, baseSeams(fsLink)).pipe(Effect.flip));
    expect(errLink).toBeInstanceOf(ProviderUnavailableError);
    expect(fsLink.chmodCalls).toEqual([]);
    expect(fsLink.nodes.get(normalize(evilTarget))).toEqual({ kind: "dir", uid, mode: 0o700 });
  });

  test("name is deterministic from realpath of runtimeDir", async () => {
    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const a = await run(resolveManagedRuntimeDir(runtimeDir, baseSeams(fs)));
    const b = await run(resolveManagedRuntimeDir(runtimeDir, baseSeams(fs)));
    expect(a).toBe(b);
    expect(a).toBe(expectedUnderXdg);
  });

  test("symlinked ancestor resolves identically before and after runtimeDir is created", async () => {
    const linkedParent = "/linked-root";
    const realParent = "/real-root";
    const missingRuntimeDir = `${linkedParent}/nested/runtime`;
    const canonicalRuntimeDir = `${realParent}/nested/runtime`;
    const expected = join(xdg, privateName(canonicalRuntimeDir));

    const fsBefore = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [realParent]: { kind: "dir", uid, mode: 0o755 },
        [linkedParent]: { kind: "symlink", uid, mode: 0o777, target: realParent },
      },
      {
        realpathFail: new Set([missingRuntimeDir, `${linkedParent}/nested`]),
        realpathMap: { [linkedParent]: realParent },
      },
    );
    const beforeCreate = await run(resolveManagedRuntimeDir(missingRuntimeDir, baseSeams(fsBefore)));
    expect(beforeCreate).toBe(expected);

    const fsAfter = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [realParent]: { kind: "dir", uid, mode: 0o755 },
        [linkedParent]: { kind: "symlink", uid, mode: 0o777, target: realParent },
        [missingRuntimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [missingRuntimeDir]: canonicalRuntimeDir } },
    );
    const afterCreate = await run(resolveManagedRuntimeDir(missingRuntimeDir, baseSeams(fsAfter)));
    expect(afterCreate).toBe(beforeCreate);
  });

  test("sync seam omitting lstat resolves synchronously via Effect.runSync", () => {
    const linkedParent = "/linked-root";
    const realParent = "/real-root";
    const missingRuntimeDir = `${linkedParent}/sub/runtime`;
    const fsWithLstat = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [realParent]: { kind: "dir", uid, mode: 0o755 },
        [linkedParent]: { kind: "symlink", uid, mode: 0o777, target: realParent },
      },
      {
        realpathFail: new Set([missingRuntimeDir, `${linkedParent}/sub`]),
        realpathMap: { [linkedParent]: realParent },
      },
    );
    const syncSeamWithoutLstat: ManagedRuntimeDirFsSeam = {
      realpath: fsWithLstat.realpath,
      stat: fsWithLstat.stat,
      mkdir: fsWithLstat.mkdir,
      chmod: fsWithLstat.chmod,
    };

    const resolved = Effect.runSync(
      resolveManagedRuntimeDir(missingRuntimeDir, baseSeams(syncSeamWithoutLstat)),
    );
    expect(resolved).toBe(join(xdg, privateName(`${realParent}/sub/runtime`)));
  });

  test("does not climb past a dangling symlink at runtimeDir or an ancestor", async () => {
    const realBase = "/real-base";
    const linkedBase = "/linked-base";
    const danglingDir = `${linkedBase}/dangling`;
    const underDangling = `${danglingDir}/runtime`;

    const fs = makeRuntimeFs(
      {
        [xdg]: { kind: "dir", uid, mode: 0o700 },
        [realBase]: { kind: "dir", uid, mode: 0o755 },
        [linkedBase]: { kind: "symlink", uid, mode: 0o777, target: realBase },
        [danglingDir]: { kind: "symlink", uid, mode: 0o777, target: "/does/not/exist" },
      },
      {
        realpathFail: new Set([underDangling, danglingDir]),
        realpathMap: { [linkedBase]: realBase },
      },
    );

    const directDangling = await run(resolveManagedRuntimeDir(danglingDir, baseSeams(fs)));
    expect(directDangling).toBe(join(xdg, privateName(resolve(danglingDir))));

    const nestedDangling = await run(resolveManagedRuntimeDir(underDangling, baseSeams(fs)));
    expect(nestedDangling).toBe(join(xdg, privateName(resolve(underDangling))));
  });

  if (process.platform !== "win32") {
    test("real temp filesystem: link/../base proves the configured spelling and uses its canonical parent", () => {
      const uid = process.getuid?.();
      if (uid === undefined) return;
      const root = mkdtempSync(join(tmpdir(), "lando-rtbase-link-"));
      try {
        const realDir = join(root, "real");
        const deepDir = join(realDir, "deep");
        const physicalBase = join(realDir, "base");
        const lexicalBase = join(root, "base");
        mkdirSync(deepDir, { recursive: true });
        mkdirSync(physicalBase);
        chmodSync(physicalBase, 0o700);
        mkdirSync(lexicalBase);
        chmodSync(lexicalBase, 0o700);
        const link = join(root, "link");
        symlinkSync(deepDir, link);
        const candidate = `${link}/../base`;
        const runtimeDir = join(root, "runtime");
        const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        const fs: ManagedRuntimeDirFsSeam = {
          ...synchronousManagedRuntimeDirFsSeam,
          stat: (path) =>
            path === `/run/user/${uid}`
              ? Effect.fail(missing)
              : synchronousManagedRuntimeDirFsSeam.stat(path),
        };

        const resolution = Effect.runSync(
          resolveManagedRuntimeBase(runtimeDir, {
            fs,
            getuid: () => uid,
            env: { XDG_RUNTIME_DIR: candidate },
          }),
        );
        const physical = realpathSync(physicalBase);
        const expectedName = privateName(join(realpathSync(root), "runtime"));

        expect(realpathSync.native(candidate)).toBe(physical);
        expect(resolution.base).toBe(physical);
        expect(resolution.privateRuntimeDir).toBe(`${physical}/${expectedName}`);
        expect(lexicalBase).not.toBe(physicalBase);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("real temp filesystem: symlinked ancestor stays identical before and after creation with synchronousManagedRuntimeDirFsSeam", () => {
      const root = mkdtempSync(join(tmpdir(), "lando-rtdir-"));
      try {
        const realParent = join(root, "real");
        const linkParent = join(root, "link");
        const xdgBase = join(root, "xdg");
        mkdirSync(realParent, { recursive: true });
        mkdirSync(xdgBase, { mode: 0o700 });
        chmodSync(xdgBase, 0o700);
        symlinkSync(realParent, linkParent);

        const runtimeViaLink = join(linkParent, "nested", "runtime");
        const expectedLeaf = privateName(join(realpathSync(realParent), "nested", "runtime"));
        const seams = {
          fs: synchronousManagedRuntimeDirFsSeam,
          env: { XDG_RUNTIME_DIR: xdgBase },
        };

        const beforeCreate = Effect.runSync(resolveManagedRuntimeDir(runtimeViaLink, seams));
        expect(beforeCreate === undefined ? undefined : basename(beforeCreate)).toBe(expectedLeaf);

        mkdirSync(runtimeViaLink, { recursive: true });
        const afterCreate = Effect.runSync(resolveManagedRuntimeDir(runtimeViaLink, seams));
        expect(afterCreate).toBe(beforeCreate);

        const dangling = join(linkParent, "dangling");
        symlinkSync(join(root, "nowhere"), dangling);
        const danglingChild = join(dangling, "runtime");
        const danglingResolved = Effect.runSync(resolveManagedRuntimeDir(danglingChild, seams));
        expect(danglingResolved === undefined ? undefined : basename(danglingResolved)).toBe(
          privateName(resolve(danglingChild)),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("prepareLaunchedManagedRuntimeDir", () => {
  const uid = 4242;
  const runtimeDir = "/data/runtime";
  const canonical = "/canonical/runtime";
  const launchStatePath = "/data/runtime/run/podman.pid.launch.json";
  const launched = join("/old/xdg", privateName(canonical));
  const current = join(`/run/user/${uid}`, privateName(canonical));
  const seams = (fs: ManagedRuntimeDirFsSeam) => ({
    fs,
    getuid: () => uid,
    env: {},
    readFile: (path: string) =>
      path === launchStatePath
        ? Effect.succeed(JSON.stringify({ pid: 1, env: { XDG_RUNTIME_DIR: launched } }))
        : Effect.fail(missing),
  });
  const baseNodes = {
    [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o700 },
    [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
  } as const;

  test("reuses the dir a still-present service launched with", async () => {
    const fs = makeRuntimeFs(
      {
        ...baseNodes,
        "/old/xdg": { kind: "dir", uid, mode: 0o40700 },
        [launched]: { kind: "dir", uid, mode: 0o700 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    expect(await run(prepareLaunchedManagedRuntimeDir(runtimeDir, seams(fs)))).toBe(launched);
  });

  test("carried recorded resolution prepares the same path when the selected dir vanishes", async () => {
    const fs = makeRuntimeFs(
      {
        ...baseNodes,
        "/old/xdg": { kind: "dir", uid, mode: 0o700 },
        [launched]: { kind: "dir", uid, mode: 0o700 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    const launchSeams = { ...seams(fs), accountHost: privateGroupHost };
    const resolution = await run(resolveManagedRuntimeTeardown(runtimeDir, launchSeams));
    expect(resolution).toEqual({ source: "recorded", privateRuntimeDir: launched, rejected: [] });

    fs.nodes.delete(normalize(launched));
    const prepared = await run(prepareManagedRuntimeTeardown(runtimeDir, launchSeams, resolution));

    expect(prepared.resolution).toEqual(resolution);
    expect(prepared.privateRuntimeDir).toBe(launched);
    expect(fs.nodes.get(normalize(launched))).toEqual({ kind: "dir", uid, mode: 0o700 });
    expect(fs.chmodCalls).toContain(normalize(launched));
    expect(fs.nodes.has(normalize(current))).toBe(false);
  });

  test("prepares the current dir once the launched one is gone", async () => {
    const fs = makeRuntimeFs(baseNodes, { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid });
    expect(await run(prepareLaunchedManagedRuntimeDir(runtimeDir, seams(fs)))).toBe(current);
  });

  test("unrecorded teardown resolves the fallback once when the child does not exist", async () => {
    const fs = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o40700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    let stats = 0;
    const countedFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      stat: (path) =>
        Effect.sync(() => {
          stats += 1;
        }).pipe(Effect.andThen(fs.stat(path))),
    };

    expect(
      await run(
        prepareLaunchedManagedRuntimeDir(runtimeDir, {
          fs: countedFs,
          getuid: () => uid,
          env: {},
          readFile: () => Effect.fail(missing),
        }),
      ),
    ).toBe(current);
    // One fallback selection plus its base revalidation before preparation.
    expect(stats).toBe(2);
  });

  test("carried fallback resolution fails closed when its base turns shared-group-writable", async () => {
    const xdg = "/xdg-fallback";
    const expectedUnderXdg = join(xdg, privateName(canonical));
    const fs = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, gid: uid, mode: 0o40775 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    let stats = 0;
    const statPaths: string[] = [];
    const countedFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      stat: (path) =>
        Effect.sync(() => {
          stats += 1;
          statPaths.push(path);
        }).pipe(Effect.andThen(fs.stat(path))),
    };
    const teardownSeams = {
      fs: countedFs,
      getuid: () => uid,
      env: { XDG_RUNTIME_DIR: xdg },
      accountHost: privateGroupHost,
      readFile: () => Effect.fail(missing),
    };
    const resolution = await run(resolveManagedRuntimeTeardown(runtimeDir, teardownSeams));
    expect(resolution).toMatchObject({
      source: "resolved",
      base: `/run/user/${uid}`,
      privateRuntimeDir: current,
    });
    expect(stats).toBe(1);

    // Candidates change after selection: the selected base becomes shared-group-writable and the
    // other candidate becomes usable; preparation must fail closed rather than fall through.
    fs.nodes.set(`/run/user/${uid}`, { kind: "dir", uid, gid: 100, mode: 0o40775 });
    fs.nodes.set(xdg, { kind: "dir", uid, gid: uid, mode: 0o40700 });

    const error = await run(
      prepareManagedRuntimeTeardown(runtimeDir, teardownSeams, resolution).pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "ProviderUnavailableError",
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [{ path: `/run/user/${uid}`, reason: "shared-group-writable", mode: "0775" }],
      },
    });
    expect(error.remediation).toContain(`chmod g-w '/run/user/${uid}'`);
    expect(statPaths).toEqual([`/run/user/${uid}`, `/run/user/${uid}`]);
    expect(fs.nodes.has(normalize(expectedUnderXdg))).toBe(false);
    expect(fs.mkdirCalls).toEqual([]);
    expect(fs.chmodCalls).toEqual([]);
  });

  test("carried absent teardown resolution fails closed with its candidates when candidates change", async () => {
    const xdg = "/xdg-fallback";
    const fs = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, gid: 100, mode: 0o40775 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    let stats = 0;
    const countedFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      stat: (path) =>
        Effect.sync(() => {
          stats += 1;
        }).pipe(Effect.andThen(fs.stat(path))),
    };
    const teardownSeams = {
      fs: countedFs,
      getuid: () => uid,
      env: { XDG_RUNTIME_DIR: xdg },
      accountHost: privateGroupHost,
      readFile: () => Effect.fail(missing),
    };
    const resolution = await run(resolveManagedRuntimeTeardown(runtimeDir, teardownSeams));
    expect(resolution).toMatchObject({
      source: "resolved",
      privateRuntimeDir: undefined,
      rejected: [
        { path: `/run/user/${uid}`, reason: "shared-group-writable" },
        { path: xdg, reason: "missing" },
      ],
    });
    expect(stats).toBe(2);
    fs.nodes.set(`/run/user/${uid}`, { kind: "dir", uid, gid: uid, mode: 0o40775 });

    const error = await run(
      prepareManagedRuntimeTeardown(runtimeDir, teardownSeams, resolution).pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        candidates: [
          { path: `/run/user/${uid}`, reason: "shared-group-writable" },
          { path: xdg, reason: "missing" },
        ],
      },
    });
    expect(stats).toBe(2);
    expect(fs.mkdirCalls).toEqual([]);
  });

  test("a newly accepted private-group /run/user base keeps the recorded teardown dir", async () => {
    const preferredBase = `/run/user/${uid}`;
    const fs = makeRuntimeFs(
      {
        [preferredBase]: { kind: "dir", uid, gid: uid, mode: 0o40775 },
        "/old/xdg": { kind: "dir", uid, mode: 0o40700 },
        [launched]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
    );
    const launchSeams = { ...seams(fs), accountHost: privateGroupHost };

    expect(await run(resolveManagedRuntimeBase(runtimeDir, launchSeams))).toMatchObject({
      base: preferredBase,
      privateRuntimeDir: current,
    });
    expect(await run(prepareLaunchedManagedRuntimeDir(runtimeDir, launchSeams))).toBe(launched);
  });
});

describe("managedRuntimeDirForTeardown", () => {
  const uid = 4242;
  const runtimeDir = "/data/runtime";
  const canonical = "/canonical/runtime";
  const launchStatePath = "/data/runtime/run/podman.pid.launch.json";
  const fs = makeRuntimeFs(
    {
      [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o700 },
      [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
    },
    { realpathMap: { [runtimeDir]: canonical }, mkdirUid: uid },
  );
  const seams = (launchState: string | undefined) => ({
    fs,
    getuid: () => uid,
    env: {},
    readFile: (path: string) =>
      path === launchStatePath && launchState !== undefined
        ? Effect.succeed(launchState)
        : Effect.fail(missing),
  });
  const launchedWith = (dir: string) => JSON.stringify({ pid: 1, env: { XDG_RUNTIME_DIR: dir } });

  test("uses the launch-recorded dir while it still exists after the session base moved", async () => {
    const launched = join("/old/xdg", privateName(canonical));
    const fsWithLaunched = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o700 },
        [launched]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    const launchSeams = {
      fs: fsWithLaunched,
      getuid: () => uid,
      env: {},
      readFile: (path: string) =>
        path === launchStatePath ? Effect.succeed(launchedWith(launched)) : Effect.fail(missing),
    };
    expect(await run(managedRuntimeDirForTeardown(runtimeDir, launchSeams))).toBe(launched);
  });

  test("fails closed naming the recorded dir when its lstat is EACCES", async () => {
    const launched = join("/old/xdg", privateName(canonical));
    const fs = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o700 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    let fallbackStats = 0;
    const unreadableFs: ManagedRuntimeDirFsSeam = {
      ...fs,
      stat: (path) =>
        Effect.sync(() => {
          fallbackStats += 1;
        }).pipe(Effect.andThen(fs.stat(path))),
      lstat: () => Effect.fail(Object.assign(new Error("permission denied"), { code: "EACCES" })),
    };
    const unreadableSeams = {
      fs: unreadableFs,
      getuid: () => uid,
      env: {},
      readFile: (path: string) =>
        path === launchStatePath ? Effect.succeed(launchedWith(launched)) : Effect.fail(missing),
    };

    const resolvedError = await run(
      resolveManagedRuntimeTeardown(runtimeDir, unreadableSeams).pipe(Effect.flip),
    );
    expect(resolvedError).toBeInstanceOf(ProviderUnavailableError);
    expect(resolvedError).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        privateDir: { path: launched, reason: "prepare-failed" },
      },
    });
    expect(resolvedError.remediation).toContain(launched);

    const preparedError = await run(
      prepareLaunchedManagedRuntimeDir(runtimeDir, unreadableSeams).pipe(Effect.flip),
    );
    expect(preparedError).toMatchObject({
      details: {
        prerequisite: "xdg-runtime-dir",
        privateDir: { path: launched, reason: "prepare-failed" },
      },
    });
    expect(fallbackStats).toBe(0);
    expect(fs.mkdirCalls).toEqual([]);
    expect(fs.chmodCalls).toEqual([]);
  });

  test("selects the current resolution when the launch-recorded dir is gone", async () => {
    const launched = join("/old/xdg", privateName(canonical));
    const resolved = join(`/run/user/${uid}`, privateName(canonical));
    expect(await run(managedRuntimeDirForTeardown(runtimeDir, seams(launchedWith(launched))))).toBe(resolved);
  });

  test("keeps the launch-recorded dir when a newly accepted preferred base wins", async () => {
    const preferredBase = `/run/user/${uid}`;
    const recorded = join("/old/xdg", privateName(canonical));
    const privateGroupFs = makeRuntimeFs(
      {
        [preferredBase]: { kind: "dir", uid, gid: uid, mode: 0o40775 },
        [runtimeDir]: { kind: "dir", uid, mode: 0o755 },
      },
      { realpathMap: { [runtimeDir]: canonical } },
    );
    privateGroupFs.nodes.set(recorded, { kind: "dir", uid, mode: 0o700 });
    const preferenceSeams = {
      fs: privateGroupFs,
      getuid: () => uid,
      env: {},
      accountHost: privateGroupHost,
      readFile: (path: string) =>
        path === launchStatePath ? Effect.succeed(launchedWith(recorded)) : Effect.fail(missing),
    };

    expect(await run(resolveManagedRuntimeBase(runtimeDir, preferenceSeams))).toMatchObject({
      base: preferredBase,
      privateRuntimeDir: join(preferredBase, privateName(canonical)),
    });
    expect(await run(managedRuntimeDirForTeardown(runtimeDir, preferenceSeams))).toBe(recorded);
  });

  test("ignores a record whose name does not belong to this runtime dir", async () => {
    const resolved = join(`/run/user/${uid}`, privateName(canonical));
    expect(await run(managedRuntimeDirForTeardown(runtimeDir, seams(launchedWith("/tmp/elsewhere"))))).toBe(
      resolved,
    );
    expect(await run(managedRuntimeDirForTeardown(runtimeDir, seams(undefined)))).toBe(resolved);
  });

  test("canonicalizes symlinked ancestor in managedRuntimeDirForTeardown before runtimeDir exists", async () => {
    const linkedParent = "/linked-root";
    const realParent = "/real-root";
    const missingRuntimeDir = `${linkedParent}/nested/runtime`;
    const canonicalRuntimeDir = `${realParent}/nested/runtime`;
    const recorded = join("/old/xdg", privateName(canonicalRuntimeDir));
    const missingLaunchPath = `${missingRuntimeDir}/run/podman.pid.launch.json`;
    const linkFs = makeRuntimeFs(
      {
        [`/run/user/${uid}`]: { kind: "dir", uid, mode: 0o700 },
        [realParent]: { kind: "dir", uid, mode: 0o755 },
        [linkedParent]: { kind: "symlink", uid, mode: 0o777, target: realParent },
      },
      {
        realpathFail: new Set([missingRuntimeDir, `${linkedParent}/nested`]),
        realpathMap: { [linkedParent]: realParent },
      },
    );
    const result = await run(
      managedRuntimeDirForTeardown(missingRuntimeDir, {
        fs: linkFs,
        getuid: () => uid,
        env: {},
        readFile: (path) =>
          path === missingLaunchPath ? Effect.succeed(launchedWith(recorded)) : Effect.fail(missing),
      }),
    );
    expect(result).toBe(join(`/run/user/${uid}`, privateName(canonicalRuntimeDir)));
  });
});

describe("terminateManagedPause", () => {
  const privateDir = "/private/runtime";
  const pausePath = join(privateDir, "libpod", "tmp", "pause.pid");
  const nsPath = join(privateDir, "libpod", "tmp", "ns_handles");
  const ourUid = 1000;

  const processSeam = (
    alive: boolean,
    killed: Array<{ pid: number; signal: NodeJS.Signals }>,
  ): ManagedPauseProcessSeam => ({
    isAlive: () => Effect.succeed(alive),
    kill: (pid, signal) =>
      Effect.sync(() => {
        killed.push({ pid, signal });
      }),
  });

  const pauseEnviron = (xdg: string) => `HOME=/home/u\0XDG_RUNTIME_DIR=${xdg}\0_PODMAN_PAUSE=1\0`;

  test("SIGKILLs only when alive, status Uid matches, and user ns differs; cleans paths", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({
      pausePid: "4242\n",
      statusByPid: { 4242: pauseStatus(ourUid) },
      nsSelf: "user:[1]",
      nsByPid: { 4242: "user:[2]" },
      environByPid: { 4242: pauseEnviron(privateDir) },
    });
    const completed = await run(
      terminateManagedPause(privateDir, { fs, process: processSeam(true, killed), getuid: () => ourUid }),
    );
    expect(completed).toBe(true);
    expect(killed).toEqual([{ pid: 4242, signal: "SIGKILL" }]);
    expect(fs.unlinked).toEqual([pausePath, nsPath]);
  });

  test("does not kill another data root's pause that reused the recorded pid", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({
      pausePid: "4242\n",
      statusByPid: { 4242: pauseStatus(ourUid) },
      nsSelf: "user:[1]",
      nsByPid: { 4242: "user:[2]" },
      environByPid: { 4242: pauseEnviron("/run/user/1000/lando-0123456789abcdef") },
    });
    await run(
      terminateManagedPause(privateDir, { fs, process: processSeam(true, killed), getuid: () => ourUid }),
    );
    expect(killed).toEqual([]);
    expect(fs.unlinked).toEqual([]);
  });

  test("a failed pause kill cannot authorize a stopped receipt", async () => {
    const fs = makePauseFs({
      pausePid: "4242",
      statusByPid: { 4242: pauseStatus(ourUid) },
      nsSelf: "user:[1]",
      nsByPid: { 4242: "user:[2]" },
      environByPid: { 4242: pauseEnviron(privateDir) },
    });
    const completed = await run(
      terminateManagedPause(privateDir, {
        fs,
        getuid: () => ourUid,
        process: { isAlive: () => Effect.succeed(true), kill: () => Effect.fail(new Error("EPERM")) },
      }),
    );
    expect(completed).toBe(false);
    expect(fs.unlinked).toEqual([]);
  });

  test("does not kill when user ns matches (pid reuse fail-safe)", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({
      pausePid: "9",
      statusByPid: { 9: pauseStatus(1) },
      nsSelf: "user:[same]",
      nsByPid: { 9: "user:[same]" },
    });
    await run(terminateManagedPause("/p", { fs, process: processSeam(true, killed), getuid: () => 1 }));
    expect(killed).toEqual([]);
    expect(fs.unlinked).toEqual([]);
  });

  test("does not kill when /proc/<pid>/status Uid differs (ignores any proc stat)", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({
      pausePid: "9",
      statusByPid: { 9: pauseStatus(2) },
      nsSelf: "user:[a]",
      nsByPid: { 9: "user:[b]" },
    });
    await run(terminateManagedPause("/p", { fs, process: processSeam(true, killed), getuid: () => 1 }));
    expect(killed).toEqual([]);
    expect(fs.unlinked).toEqual([]);
  });

  test("does not kill when status Uid line is missing", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({
      pausePid: "9",
      statusByPid: { 9: "Name:\tother\nState:\tR\n" },
      nsSelf: "user:[a]",
      nsByPid: { 9: "user:[b]" },
    });
    await run(terminateManagedPause("/p", { fs, process: processSeam(true, killed), getuid: () => 1 }));
    expect(killed).toEqual([]);
  });

  test("cleans stale pid file when process is dead without killing", async () => {
    const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const fs = makePauseFs({ pausePid: "9" });
    await run(terminateManagedPause("/p", { fs, process: processSeam(false, killed), getuid: () => 1 }));
    expect(killed).toEqual([]);
    expect(fs.unlinked.some((p) => p.endsWith("pause.pid"))).toBe(true);
  });
});
