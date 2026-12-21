import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { privateRuntimeDirName } from "@lando/container-runtime/podman/managed-invocation";
import type {
  ManagedRuntimeDirFsSeam,
  ManagedRuntimeDirStat,
} from "@lando/container-runtime/podman/managed-runtime-base";
import { runtimeLayoutPaths } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import type { PluginDoctorReport } from "@lando/sdk/plugins";
import { type HostPlatform, PluginDoctorReport as PluginDoctorReportSchema } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

import { makeManagedRuntimeDirCheck } from "../src/managed-runtime-dir-check.ts";

const uid = 1000;
const userDataRoot = "/tmp/lando-runtime-dir-doctor";
const runtimeDir = runtimeLayoutPaths(userDataRoot, "linux").runtimeDir;
const runUser = `/run/user/${uid}`;
const xdg = "/xdg/runtime";

const passwd = [
  "root:x:0:0:root:/root:/bin/bash",
  `ada:x:${uid}:${uid}:Ada:/home/ada:/bin/bash`,
  "grace:x:5000:5000:Grace:/home/grace:/bin/bash",
].join("\n");
const group = ["root:x:0:", `ada:x:${uid}:`, "users:x:100:"].join("\n");
const privateGroupHost: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => passwd,
  readGroup: () => group,
};

const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });

interface BaseNode {
  readonly uid?: number;
  readonly gid?: number;
  readonly mode: number;
}

const fsSeam = (
  table: Readonly<Record<string, BaseNode>>,
): ManagedRuntimeDirFsSeam & { readonly mutations: string[] } => {
  const mutations: string[] = [];
  const statFor = (path: string): ManagedRuntimeDirStat => {
    const node = table[path];
    if (node === undefined) throw missing;
    return {
      isDirectory: true,
      isSymbolicLink: false,
      uid: node.uid ?? uid,
      gid: node.gid ?? node.uid ?? uid,
      mode: node.mode,
    };
  };
  return {
    mutations,
    realpath: (path) => Effect.succeed(path),
    stat: (path) =>
      Effect.try({
        try: () => statFor(path),
        catch: (cause) => cause,
      }),
    mkdir: (path) =>
      Effect.sync(() => {
        mutations.push(`mkdir:${path}`);
      }),
    chmod: (path) =>
      Effect.sync(() => {
        mutations.push(`chmod:${path}`);
      }),
  };
};

const runCheck = (input: {
  readonly bases: Readonly<Record<string, BaseNode>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: HostPlatform;
  readonly providerId?: string;
  readonly userDataRoot?: string | undefined;
}) => {
  const fs = fsSeam(input.bases);
  const check = makeManagedRuntimeDirCheck({
    fs,
    getuid: () => uid,
    accountHost: privateGroupHost,
  });
  return Effect.runPromise(
    check.run({
      providerId: input.providerId ?? "lando",
      platform: input.platform ?? "linux",
      env: input.env ?? {},
      userDataRoot: "userDataRoot" in input ? input.userDataRoot : userDataRoot,
      binDir: undefined,
      stateDir: undefined,
    }),
  ).then((reports) => ({ reports, mutations: fs.mutations }));
};

const expectValidReport = (report: PluginDoctorReport | undefined) => {
  expect(report).toBeDefined();
  if (report === undefined) return;
  const decoded = Schema.decodeUnknownResult(PluginDoctorReportSchema, { onExcessProperty: "error" })(report);
  expect(Result.isSuccess(decoded)).toBe(true);
};

describe("managed runtime directory base doctor check", () => {
  test("passes with the selected base for a 0775 private-group /run/user/<uid>", async () => {
    const { reports, mutations } = await runCheck({
      bases: { [runUser]: { uid, gid: uid, mode: 0o40775 } },
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      name: "managed-runtime-dir-base",
      status: "pass",
      severity: "info",
      context: {
        base: runUser,
        privateRuntimeDir: join(runUser, privateRuntimeDirName(runtimeDir)),
      },
    });
    expect(reports[0]?.context.fallbackFrom).toBeUndefined();
    expect(reports[0]?.solutions).toEqual([]);
    expect(mutations).toEqual([]);
    expectValidReport(reports[0]);
  });

  test("passes with a working fallback and notes the rejected preferred candidate", async () => {
    const { reports } = await runCheck({
      bases: {
        [runUser]: { uid, gid: 100, mode: 0o40775 },
        [xdg]: { uid, gid: uid, mode: 0o40700 },
      },
      env: { XDG_RUNTIME_DIR: xdg },
    });

    expect(reports).toMatchObject([
      {
        status: "pass",
        context: {
          base: xdg,
          privateRuntimeDir: join(xdg, privateRuntimeDirName(runtimeDir)),
          fallbackFrom: [runUser],
        },
      },
    ]);
  });

  test("warns with reason, path, and mode when no candidate works because the group is shared", async () => {
    const { reports, mutations } = await runCheck({
      bases: { [runUser]: { uid, gid: 100, mode: 0o40775 } },
    });

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      name: "managed-runtime-dir-base",
      status: "warn",
      severity: "warn",
      context: {
        reason: "shared-group-writable",
        path: runUser,
        mode: "0775",
      },
    });
    expect(reports[0]?.solutions[0]?.description).toContain(`chmod g-w '${runUser}'`);
    expect(reports[0]?.solutions[0]?.description).toContain("lando doctor");
    expect(reports[0]?.solutions[0]?.description).not.toContain("mode 0700");
    expect(mutations).toEqual([]);
    expectValidReport(reports[0]);
  });

  test("warns with the world-writable reason for a sticky 1777 base", async () => {
    const { reports } = await runCheck({
      bases: { [runUser]: { uid, gid: uid, mode: 0o41777 } },
    });

    expect(reports).toMatchObject([
      {
        status: "warn",
        context: { reason: "world-writable", path: runUser, mode: "1777" },
      },
    ]);
  });

  test("warns with the ancestry refusal path and mode when the configured base has a shared-group-writable ancestor", async () => {
    const sharedAncestor = "/run";
    const { reports, mutations } = await runCheck({
      bases: {
        "/": { uid: 0, gid: 0, mode: 0o40755 },
        [sharedAncestor]: { uid: 0, gid: 100, mode: 0o40775 },
      },
    });

    expect(reports).toMatchObject([
      {
        name: "managed-runtime-dir-base",
        status: "warn",
        severity: "warn",
        context: {
          reason: "shared-group-writable",
          path: sharedAncestor,
          mode: "0775",
        },
      },
    ]);
    expect(reports[0]?.solutions[0]?.description).toContain(`chmod g-w '${sharedAncestor}'`);
    expect(mutations).toEqual([]);
    expectValidReport(reports[0]);
  });

  test("warns with the missing reason and no mode when no candidate exists", async () => {
    const { reports } = await runCheck({ bases: {} });

    expect(reports).toMatchObject([
      {
        status: "warn",
        context: { reason: "missing", path: runUser },
      },
    ]);
    expect(reports[0]?.context.mode).toBeUndefined();
  });

  test.each([
    ["darwin", "lando"],
    ["win32", "lando"],
    ["linux", "docker"],
    ["linux", "podman"],
  ] as const)("skips non-managed or non-Linux endpoint %s/%s", async (platform, providerId) => {
    const { reports } = await runCheck({
      bases: { [runUser]: { uid, gid: 100, mode: 0o40775 } },
      platform,
      providerId,
    });

    expect(reports).toEqual([]);
  });

  test("skips when no user data root is known", async () => {
    const { reports } = await runCheck({
      bases: { [runUser]: { uid, gid: 100, mode: 0o40775 } },
      userDataRoot: undefined,
    });

    expect(reports).toEqual([]);
  });
});
