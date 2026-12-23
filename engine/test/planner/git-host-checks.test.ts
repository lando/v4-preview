import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileIoError, FilePermissionError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ProviderId } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { readCachedAppPlan, writeCachedAppPlan } from "../../src/cache/app-plan.ts";
import * as Cache from "../../src/cache/service.ts";
import {
  readGitDirectories,
  sameGitDirectories,
  worktreeGitMounts,
} from "../../src/planner/git-host-checks.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

test.each(["stat", "gitfile", "commondir"] as const)("ignores filesystem failures at %s", async (failure) => {
  // Given a Git metadata probe whose filesystem boundary fails.
  const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  const fileSystem = {
    ...fs,
    stat:
      failure === "stat"
        ? (path: string) =>
            Effect.fail(
              new FileIoError({
                path,
                message: "unavailable",
                remediation:
                  "Ensure the reported path exists and is readable/writable by this user, then re-run the command.",
              }),
            )
        : () => Effect.succeed({ size: 20, mtimeMs: 0, isFile: true, isDirectory: false }),
    readText: (path: string) =>
      failure === "commondir" && path === "/app/.git"
        ? Effect.succeed("gitdir: /repo/.git/worktrees/app\n")
        : Effect.fail(new FilePermissionError({ path, message: "denied" })),
  };
  // When discovering worktree metadata.
  const result = await Effect.runPromise(readGitDirectories("/app/.git", "/app", fileSystem));
  // Then planning gets no metadata mounts, rather than a failure.
  expect(result).toBeNull();
});

test.each(["", "C:repo\\.git", "/", "../shared\nextra"])("rejects invalid commondir %j", async (common) => {
  // Given a valid gitfile followed by invalid shared-directory metadata.
  const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  // When reading the two metadata files.
  const result = await Effect.runPromise(
    readGitDirectories("/app/.git", "/app", {
      ...fs,
      stat: () => Effect.succeed({ size: 20, mtimeMs: 0, isFile: true, isDirectory: false }),
      readText: (path) => Effect.succeed(path === "/app/.git" ? "gitdir: /repo/worktree" : common),
    }),
  );
  // Then neither metadata directory becomes a bind target.
  expect(result).toBeNull();
});

const service = makeServicePlanFixture({
  type: "node",
  provider: ProviderId.make("lando"),
  mounts: [
    {
      type: "bind",
      role: "app",
      source: "/app",
      target: PortablePath.make("/app"),
      readOnly: false,
      excludes: [],
      includes: [],
      realization: "passthrough",
    },
  ],
});

const directories = {
  gitDir: "/repo.git/worktrees/app",
  commonDir: "/repo.git",
  containerGitDir: "/repo.git/worktrees/app",
  containerCommonDir: "/repo.git",
  gitFileContent: null,
  commonDirFileContent: null,
};

test.each(["identical bind", "read-only volume", "storage"] as const)(
  "never overrides an authored %s at the Git destination",
  (kind) => {
    // Given authored intent already targeting the common-directory destination.
    const authored = makeServicePlanFixture({
      ...service,
      ...(kind === "storage"
        ? {
            mounts: [
              ...service.mounts,
              { type: "volume", store: "repo", target: PortablePath.make("/repo.git"), readOnly: false },
            ],
          }
        : {
            mounts: [
              ...service.mounts,
              kind === "identical bind"
                ? {
                    type: "bind",
                    source: "/repo.git",
                    target: PortablePath.make("/repo.git"),
                    readOnly: false,
                    createHostPath: false,
                    realization: "passthrough",
                  }
                : { type: "volume", store: "repo", target: PortablePath.make("/repo.git"), readOnly: true },
            ],
          }),
    });
    // When the planner considers the same metadata directory.
    const additions = worktreeGitMounts(authored, directories);
    // Then the authored entry is the only one at that destination.
    expect(additions).toEqual([]);
  },
);

test("rejects a gitdir that is not a Git directory", async () => {
  // Given a gitfile pointing at a directory without HEAD, like `gitdir: /etc`.
  const root = await mkdtemp(join(tmpdir(), "lando-git-not-git-"));
  try {
    await mkdir(join(root, "plain"));
    await Bun.write(join(root, ".git"), "gitdir: plain\n");
    const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
    // When reading the metadata directories, for both a temp dir and /etc.
    const plain = await Effect.runPromise(readGitDirectories(join(root, ".git"), "/app", fs));
    await Bun.write(join(root, ".git"), "gitdir: /etc\n");
    const etc = await Effect.runPromise(readGitDirectories(join(root, ".git"), "/app", fs));
    // Then nothing is mounted.
    expect(plain).toBeNull();
    expect(etc).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not add Git metadata binds behind an effective .git overlay", () => {
  // Given a service that explicitly shadows .git.
  const target = makeServicePlanFixture({
    ...service,
    mounts: [
      ...service.mounts,
      { type: "volume", store: "git-shadow", target: PortablePath.make("/app/.git"), readOnly: false },
    ],
  });
  // When metadata mounts are derived.
  const additions = worktreeGitMounts(target, directories);
  // Then authored overlay isolation wins over automatic Git support.
  expect(additions).toEqual([]);
});

test("invalidates cached Git metadata paths when commondir changes", async () => {
  // Given a cached plan recording resolved Git directories.
  const root = await mkdtemp(join(tmpdir(), "lando-git-host-cache-"));
  try {
    const path = join(root, ".git");
    const gitDir = join(root, "metadata");
    await Bun.write(path, "gitdir: metadata\n");
    await Bun.write(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(root, "common-a", "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(root, "common-b", "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(gitDir, "commondir"), "../common-a\n");
    const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
    const resolved = await Effect.runPromise(readGitDirectories(path, "/app", fs));
    expect(resolved).toEqual({
      gitDir,
      commonDir: join(root, "common-a"),
      containerGitDir: "/app/metadata",
      containerCommonDir: "/app/common-a",
      gitFileContent: null,
      commonDirFileContent: null,
    });
    const plan = makeExecutableAppPlanFixture({
      id: AppId.make("git-cache"),
      name: "git-cache",
      slug: "git-cache",
      root: AbsolutePath.make(root),
      provider: ProviderId.make("lando"),
      services: {},
    });
    const input = { cacheRoot: root, appName: plan.name, appRoot: root, key: "git-cache" };
    await Effect.runPromise(
      writeCachedAppPlan({
        ...input,
        plan,
        gitHostChecks: [{ path, target: "/app", directories: resolved }],
      }).pipe(Effect.provide(Cache.layer)),
    );
    expect(await Effect.runPromise(readCachedAppPlan({ ...input, fileSystem: fs }))).not.toBeNull();
    // When only the shared metadata path changes.
    await Bun.write(join(gitDir, "commondir"), "../common-b\n");
    const cached = await Effect.runPromise(readCachedAppPlan({ ...input, fileSystem: fs }));
    // Then the old bind mount decision cannot be reused.
    expect(cached).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A fake host filesystem where every path is a file and only the two metadata files have content. */
const fakeGitHost = async (gitFile: string, commonDir: string) => {
  const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  return {
    ...fs,
    stat: () => Effect.succeed({ size: 20, mtimeMs: 0, isFile: true, isDirectory: false }),
    readText: (path: string) => Effect.succeed(path.endsWith("commondir") ? commonDir : gitFile),
  };
};

test("mounts the common git dir for a Windows worktree and translates the gitfile", async () => {
  // Given a Windows app root whose gitfile names the worktree git dir by drive path,
  // as Git for Windows writes it, with the usual relative commondir.
  const fileSystem = await fakeGitHost("gitdir: C:/Users/u/repo/.git/worktrees/app\n", "../..\n");
  // When discovering worktree metadata.
  const resolved = await Effect.runPromise(readGitDirectories("C:\\Users\\u\\app/.git", "/app", fileSystem));
  // Then host dirs stay Windows paths for the provider, container dirs are the
  // translated POSIX paths, and the gitfile gets a translated overlay because
  // container git would resolve `C:/...` relative to /app.
  expect(resolved).toEqual({
    gitDir: "C:\\Users\\u\\repo\\.git\\worktrees\\app",
    commonDir: "C:\\Users\\u\\repo\\.git",
    containerGitDir: "/mnt/c/Users/u/repo/.git/worktrees/app",
    containerCommonDir: "/mnt/c/Users/u/repo/.git",
    gitFileContent: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
    commonDirFileContent: null,
  });
  // And the plan binds the common dir at the translated target and shadows
  // /app/.git with the translated gitfile.
  const windowsService = makeServicePlanFixture({
    ...service,
    mounts: [
      {
        type: "bind",
        role: "app",
        source: "C:\\Users\\u\\app",
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
        realization: "passthrough",
      },
    ],
  });
  expect(worktreeGitMounts(windowsService, resolved)).toEqual([
    {
      type: "bind",
      origin: "derived",
      source: "C:\\Users\\u\\repo\\.git",
      target: PortablePath.make("/mnt/c/Users/u/repo/.git"),
      readOnly: false,
      createHostPath: false,
      realization: "passthrough",
    },
    {
      type: "inline",
      origin: "derived",
      target: PortablePath.make("/app/.git"),
      content: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
      mode: 0o444,
      readOnly: true,
    },
  ]);
});

test("translates a UNC worktree git dir under /mnt/unc", async () => {
  // Given an app root and gitfile on a UNC share.
  const fileSystem = await fakeGitHost("gitdir: \\\\server\\share\\repo\\.git\\worktrees\\app\n", "../..\n");
  const resolved = await Effect.runPromise(
    readGitDirectories("\\\\server\\share\\app/.git", "/app", fileSystem),
  );
  expect(resolved).toMatchObject({
    gitDir: "\\\\server\\share\\repo\\.git\\worktrees\\app",
    commonDir: "\\\\server\\share\\repo\\.git",
    containerCommonDir: "/mnt/unc/server/share/repo/.git",
    gitFileContent: "gitdir: /mnt/unc/server/share/repo/.git/worktrees/app\n",
    commonDirFileContent: null,
  });
});

test("a relative gitfile on a Windows host needs no overlay", async () => {
  // Given a relative-paths worktree: container git resolves the gitfile from
  // /app exactly as written, so the common dir mounts where it resolves.
  const fileSystem = await fakeGitHost("gitdir: ../repo/.git/worktrees/app\n", "../..\n");
  const resolved = await Effect.runPromise(readGitDirectories("C:\\Users\\u\\app/.git", "/app", fileSystem));
  expect(resolved).toEqual({
    gitDir: "C:\\Users\\u\\repo\\.git\\worktrees\\app",
    commonDir: "C:\\Users\\u\\repo\\.git",
    containerGitDir: "/repo/.git/worktrees/app",
    containerCommonDir: "/repo/.git",
    gitFileContent: null,
    commonDirFileContent: null,
  });
});

test("translates a backslash gitfile and an absolute Windows commondir", async () => {
  // Given metadata spelled with backslashes and an absolute commondir, neither
  // of which container git can resolve as written.
  const fileSystem = await fakeGitHost("gitdir: ..\\repo\\.git\\worktrees\\app\n", "C:/Users/u/repo/.git\n");
  const resolved = await Effect.runPromise(readGitDirectories("C:\\Users\\u\\app/.git", "/app", fileSystem));
  expect(resolved).toMatchObject({
    containerGitDir: "/mnt/c/Users/u/repo/.git/worktrees/app",
    containerCommonDir: "/mnt/c/Users/u/repo/.git",
    gitFileContent: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
    commonDirFileContent: "/mnt/c/Users/u/repo/.git\n",
  });
  // And both translated files are planned as inline overlays.
  const mounts = worktreeGitMounts(service, resolved);
  expect(mounts.filter((mount) => mount.type === "inline")).toEqual([
    expect.objectContaining({ target: PortablePath.make("/app/.git") }),
    expect.objectContaining({
      target: PortablePath.make("/mnt/c/Users/u/repo/.git/worktrees/app/commondir"),
      content: "/mnt/c/Users/u/repo/.git\n",
    }),
  ]);
});

test("overlay content participates in cached-plan comparison", () => {
  // Given the same directories with and without a translated gitfile, as when
  // only the gitfile spelling changes between plans.
  const translated = { ...directories, gitFileContent: "gitdir: /repo.git/worktrees/app\n" };
  expect(sameGitDirectories(directories, translated)).toBe(false);
  expect(sameGitDirectories(translated, { ...translated })).toBe(true);
});

test("an authored .git overlay also suppresses the translated gitfile", () => {
  // Given authored isolation at .git and directories that would overlay it.
  const target = makeServicePlanFixture({
    ...service,
    mounts: [
      ...service.mounts,
      { type: "volume", store: "git-shadow", target: PortablePath.make("/app/.git"), readOnly: false },
    ],
  });
  expect(
    worktreeGitMounts(target, { ...directories, gitFileContent: "gitdir: /repo.git/worktrees/app\n" }),
  ).toEqual([]);
});
