import { describe, expect, test } from "bun:test";
import { parseRootPrivacyArgs } from "@lando/engine/host/root-privacy-repair";
import { makeLandoPaths, makeLandoPathsFromRoots } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { HostChangeFailedError } from "@lando/sdk/errors";
import type { HostChangeStepRunner, ProcessResult } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import {
  REPAIR_ROOT_PRIVACY,
  type RootPrivacyRepairInput,
  type RootPrivacyStat,
  planRootPrivacyRepair,
} from "../../src/cli/host-changes/root-privacy-change.ts";

const UID = 1000;
const GID = 1000;
const HOME = "/home/dev";
const env = { HOME };
const paths = makeLandoPaths({ env, platform: "linux", sources: { user: false, env: false } });
const { roots } = paths;
const data = roots.userDataRoot;
const cache = roots.userCacheRoot;
const conf = roots.userConfRoot;
const reports = `${cache}/web-reports`;
const invocation = ["/usr/local/bin/lando"];

interface Node {
  readonly mode: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly directory?: boolean;
  readonly symlink?: boolean;
  readonly dev?: bigint;
  readonly ino?: bigint;
}

const baseTree = (): Record<string, Node> => ({
  "/": { mode: 0o755, uid: 0, gid: 0 },
  "/home": { mode: 0o755, uid: 0, gid: 0 },
  [HOME]: { mode: 0o755, uid: UID, gid: GID },
  [`${HOME}/.local`]: { mode: 0o755, uid: UID, gid: GID },
  [`${HOME}/.local/share`]: { mode: 0o755, uid: UID, gid: GID },
  [`${HOME}/.cache`]: { mode: 0o755, uid: UID, gid: GID },
  [`${HOME}/.config`]: { mode: 0o755, uid: UID, gid: GID },
  [data]: { mode: 0o755, uid: UID, gid: GID, ino: 11n },
  [cache]: { mode: 0o755, uid: UID, gid: GID, ino: 12n },
  [conf]: { mode: 0o755, uid: UID, gid: GID, ino: 13n },
});

const lstat = (tree: Record<string, Node>) => {
  const inoes = new Map(Object.keys(tree).map((path, index) => [path, BigInt(100 + index)] as const));
  return async (path: string): Promise<RootPrivacyStat> => {
    const node = tree[path];
    if (node === undefined) throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
    return {
      mode: node.mode,
      uid: node.uid ?? UID,
      gid: node.gid ?? GID,
      dev: node.dev ?? 5n,
      ino: node.ino ?? inoes.get(path) ?? 1n,
      isDirectory: () => node.directory ?? node.symlink !== true,
      isSymbolicLink: () => node.symlink === true,
    };
  };
};

const sharedGroup: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => `dev:x:${UID}:${GID}:Dev:${HOME}:/bin/bash\n`,
  readGroup: () => `dev:x:${GID}:\nusers:x:${GID}:alice\n`,
};

const privateGroup: PrivateGroupHost = {
  exists: () => false,
  run: () => undefined,
  readPasswd: () => `root:x:0:0:root:/root:/bin/bash\ndev:x:${UID}:${GID}:Dev:${HOME}:/bin/bash\n`,
  readGroup: () => `root:x:0:\ndev:x:${GID}:\n`,
};

const plan = (
  tree: Record<string, Node>,
  options: Partial<RootPrivacyRepairInput> & { readonly lstat?: RootPrivacyRepairInput["lstat"] } = {},
) =>
  Effect.runPromise(
    planRootPrivacyRepair({
      paths,
      uid: UID,
      env,
      invocation,
      lstat: lstat(tree),
      ...options,
    }),
  );

describe.skipIf(process.platform === "win32")("planning the root privacy repair", () => {
  test("plans private-write roots and web-reports with their exact policies and manual commands", async () => {
    const tree = {
      ...baseTree(),
      [data]: { mode: 0o775, uid: UID, gid: GID, ino: 21n },
      [cache]: { mode: 0o755, uid: UID, gid: GID, ino: 22n },
      [conf]: { mode: 0o777, uid: UID, gid: GID, ino: 23n },
      [reports]: { mode: 0o755, uid: UID, gid: GID, ino: 24n },
    };

    const { targets, proposal } = await plan(tree, { host: sharedGroup });

    expect(targets).toEqual([
      { policy: "go-w", dev: 5n, ino: 21n, path: data },
      { policy: "go-w", dev: 5n, ino: 23n, path: conf },
      { policy: "0700", dev: 5n, ino: 24n, path: reports },
    ]);
    expect(proposal?.change).toMatchObject({
      id: REPAIR_ROOT_PRIVACY,
      owner: "@lando/core",
      stage: "lando-roots",
      consent: "standard",
      requirement: "recommended",
      persistent: false,
      undo: { _tag: "none" },
    });
    expect(proposal?.change.steps).toEqual([
      {
        id: "repair",
        summary: "Tighten the listed directories' permissions",
        argv: [
          "/usr/local/bin/lando",
          "__internal:repair-root-privacy",
          "--uid",
          "1000",
          "--target",
          `go-w:5:21:${data}`,
          "--target",
          `go-w:5:23:${conf}`,
          "--target",
          `0700:5:24:${reports}`,
        ],
        privileged: false,
        when: "always",
      },
    ]);
    expect(proposal?.change.manual).toBe(
      `chmod go-w '${data}' && chmod go-w '${conf}' && chmod 0700 '${reports}'`,
    );
    const parsed = parseRootPrivacyArgs(proposal?.change.steps[0]?.argv.slice(2) ?? []);
    expect(parsed).toEqual({
      uid: UID,
      targets: [
        { policy: "go-w", dev: 5n, ino: 21n, path: data },
        { policy: "go-w", dev: 5n, ino: 23n, path: conf },
        { policy: "0700", dev: 5n, ino: 24n, path: reports },
      ],
    });
  });

  test.each([
    ["already private", {}, [], baseTree()],
    ["symlinked data root", { [data]: { mode: 0o777, uid: UID, symlink: true } }, [], baseTree()],
    ["foreign-owned data root", { [data]: { mode: 0o777, uid: UID + 1, gid: GID } }, [], baseTree()],
    [
      "group-writable ancestor",
      {
        [`${HOME}/.local/share`]: { mode: 0o777, uid: UID, gid: GID },
        [data]: { mode: 0o775, uid: UID, gid: GID },
      },
      [],
      baseTree(),
    ],
    [
      "group-writable cache and web-reports",
      {
        [cache]: { mode: 0o775, uid: UID, gid: GID, ino: 31n },
        [reports]: { mode: 0o755, uid: UID, gid: GID, ino: 32n },
      },
      [
        { policy: "go-w", path: cache },
        { policy: "0700", path: reports },
      ],
      baseTree(),
    ],
    ["symlinked web-reports", { [reports]: { mode: 0o755, uid: UID, symlink: true } }, [], baseTree()],
    ["owner-only web-reports", { [reports]: { mode: 0o700, uid: UID, gid: GID } }, [], baseTree()],
  ] as const)("handles %s", async (_name, overrides, expected, tree) => {
    const subject = { ...tree, ...(overrides as Record<string, Node>) };
    const { targets, proposal } = await plan(subject, {
      host: sharedGroup,
    });

    expect(targets.map(({ policy, path: target }) => ({ policy, path: target }))).toEqual([...expected]);
    expect(proposal === undefined).toBe(expected.length === 0);
  });

  test("never targets an overridden data or cache root, including web-reports under the override", async () => {
    const customData = "/custom/data";
    const customCache = "/custom/cache";
    const customPaths = makeLandoPathsFromRoots(
      {
        ...roots,
        userDataRoot: customData,
        userCacheRoot: customCache,
        systemPluginRoot: roots.systemPluginRoot,
      },
      "linux",
    );
    const tree = {
      ...baseTree(),
      [customData]: { mode: 0o777, uid: UID, gid: GID },
      [customCache]: { mode: 0o700, uid: UID, gid: GID },
      [`${customCache}/web-reports`]: { mode: 0o755, uid: UID, gid: GID },
    };

    const { targets, proposal } = await plan(tree, { paths: customPaths });

    expect(targets).toEqual([]);
    expect(proposal).toBeUndefined();
  });

  test("a shared-group-writable default cache can be fixed with its web-reports in one plan", async () => {
    const tree = {
      ...baseTree(),
      [cache]: { mode: 0o775, uid: UID, gid: GID, ino: 41n },
      [reports]: { mode: 0o777, uid: UID, gid: GID, ino: 42n },
    };

    const { targets } = await plan(tree, { host: sharedGroup });

    expect(targets.map(({ policy, path: target }) => ({ policy, path: target }))).toEqual([
      { policy: "go-w", path: cache },
      { policy: "0700", path: reports },
    ]);
  });

  test("a 0775 root whose group is proven private is already fine and plans nothing", async () => {
    const tree = {
      ...baseTree(),
      [data]: { mode: 0o775, uid: UID, gid: GID, ino: 51n },
      [conf]: { mode: 0o775, uid: UID, gid: GID, ino: 52n },
      [cache]: { mode: 0o700, uid: UID, gid: GID, ino: 53n },
    };

    const privatePlan = await plan(tree, { host: privateGroup });
    const sharedPlan = await plan(tree, { host: sharedGroup });

    expect(privatePlan.targets).toEqual([]);
    expect(privatePlan.proposal).toBeUndefined();
    expect(sharedPlan.targets.map(({ path: target }) => target)).toEqual([data, conf]);
    expect(sharedPlan.proposal).toBeDefined();
  });

  test("web-reports under a private-group 0775 cache keeps only its exact-0700 target", async () => {
    const tree = {
      ...baseTree(),
      [cache]: { mode: 0o775, uid: UID, gid: GID, ino: 61n },
      [reports]: { mode: 0o750, uid: UID, gid: GID, ino: 62n },
    };

    const { targets } = await plan(tree, { host: privateGroup });

    expect(targets.map(({ policy, path: target }) => ({ policy, path: target }))).toEqual([
      { policy: "0700", path: reports },
    ]);
  });

  test("a root-owned default root the ownership repair gives back is a target", async () => {
    const tree = {
      ...baseTree(),
      [data]: { mode: 0o1777, uid: 0, gid: 0, ino: 71n },
    };

    const unrepaired = await plan(tree, { host: sharedGroup });
    const repaired = await plan(tree, {
      host: sharedGroup,
      rootOwnershipRepair: { paths: [data], gid: GID },
    });

    expect(unrepaired.targets).toEqual([]);
    expect(repaired.targets).toEqual([{ policy: "go-w", dev: 5n, ino: 71n, path: data }]);
  });

  test("a root-owned group-writable root is judged at the group ownership repair assigns", async () => {
    const tree = {
      ...baseTree(),
      [data]: { mode: 0o1775, uid: 0, gid: 0, ino: 72n },
    };

    const shared = await plan(tree, {
      host: sharedGroup,
      rootOwnershipRepair: { paths: [data], gid: GID },
    });
    const privateGroupPlan = await plan(tree, {
      host: privateGroup,
      rootOwnershipRepair: { paths: [data], gid: GID },
    });

    expect(shared.targets).toEqual([{ policy: "go-w", dev: 5n, ino: 72n, path: data }]);
    expect(privateGroupPlan.targets).toEqual([]);
  });

  test("a root-owned cache repair covers its root-owned web-reports directory", async () => {
    const tree = {
      ...baseTree(),
      [cache]: { mode: 0o1777, uid: 0, gid: 0, ino: 73n },
      [reports]: { mode: 0o755, uid: 0, gid: 0, ino: 74n },
    };

    const { targets } = await plan(tree, {
      host: sharedGroup,
      rootOwnershipRepair: { paths: [cache], gid: GID },
    });

    expect(targets.map(({ policy, path: target }) => ({ policy, path: target }))).toEqual([
      { policy: "go-w", path: cache },
      { policy: "0700", path: reports },
    ]);
  });

  test("a missing target is not eligible", async () => {
    const tree = baseTree();
    delete tree[data];
    tree[`${HOME}/.local/share`] = { mode: 0o755, uid: UID, gid: GID };
    const { targets } = await plan(tree);
    expect(targets).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("applying the root privacy repair", () => {
  const runner = (result: ProcessResult): HostChangeStepRunner & { readonly ran: string[] } => {
    const ran: string[] = [];
    return {
      ran,
      run: (id) =>
        Effect.sync(() => {
          ran.push(id);
          return result;
        }),
    };
  };

  const proposalFor = async (tree = { ...baseTree(), [data]: { mode: 0o777, uid: UID, gid: GID } }) => {
    const { proposal } = await plan(tree, { host: sharedGroup });
    if (proposal === undefined) throw new Error("expected a privacy repair");
    return proposal;
  };

  test("a completed password-free run reports its changed count", async () => {
    const proposal = await proposalFor();
    const result = await Effect.runPromiseExit(
      proposal.apply(runner({ exitCode: 0, stdout: '{"changed":1,"refused":[]}\n', stderr: "" })),
    );

    expect(result).toEqual(Exit.succeed({ changed: true, facts: { changed: "1" } }));
  });

  test("a refusal fails with the internal reason and the manual commands", async () => {
    const proposal = await proposalFor();
    const exit = await Effect.runPromiseExit(
      proposal.apply(runner({ exitCode: 2, stdout: '{"refused":"changed-during-repair"}\n', stderr: "" })),
    );

    const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
    const error = reason?._tag === "Fail" ? reason.error : undefined;
    expect(error).toBeInstanceOf(HostChangeFailedError);
    if (!(error instanceof HostChangeFailedError)) return;
    expect(error.message).toContain("changed-during-repair");
    expect(error.remediation).toContain(`chmod go-w '${data}'`);
  });

  test("a partial repair fails and names the refused targets", async () => {
    const proposal = await proposalFor();
    const exit = await Effect.runPromiseExit(
      proposal.apply(
        runner({
          exitCode: 3,
          stdout: `${JSON.stringify({ changed: 1, refused: [{ path: data, reason: "symlink" }] })}\n`,
          stderr: "",
        }),
      ),
    );

    const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
    const error = reason?._tag === "Fail" ? reason.error : undefined;
    expect(error).toBeInstanceOf(HostChangeFailedError);
    expect(error instanceof HostChangeFailedError ? error.message : "").toContain(`${data} (symlink)`);
  });
});
