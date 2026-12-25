import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileIoError, FileNotFoundError, FilePermissionError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  ProviderId,
  hasStructuralFileSyncCoverage,
  serviceAppMount,
} from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { readCachedAppPlan, writeCachedAppPlan } from "../../src/cache/app-plan.ts";
import * as Cache from "../../src/cache/service.ts";
import { collectFileSyncEntries } from "../../src/planner/file-sync.ts";
import {
  readGitDirectories,
  unlistedWorktreeWarnings,
  worktreeGitMounts,
} from "../../src/planner/git-host-checks.ts";
import { realizeServiceMounts } from "../../src/planner/mounts.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

/** A physical path lookup for hosts the test only describes. */
const asSpelled = (path: string) => path;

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
  const result = await Effect.runPromise(readGitDirectories("/app/.git", "/app", fileSystem, asSpelled));
  // Then planning gets no metadata mounts, rather than a failure.
  expect(result).toBeNull();
});

test.each(["", "C:\\repo\\.git", "/", "/repo/.git", "../../../other/.git", "../..\nextra"])(
  "mounts nothing when commondir is %j",
  async (common) => {
    // Given a listed worktree whose commondir does not lead to the repository that holds it.
    const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
    const texts: Record<string, string> = {
      "/app/.git": "gitdir: /repo/.git/worktrees/app",
      "/repo/.git/worktrees/app/gitdir": "/app/.git\n",
      "/repo/.git/worktrees/app/commondir": common,
    };
    const result = await Effect.runPromise(
      readGitDirectories(
        "/app/.git",
        "/app",
        {
          ...fs,
          stat: () => Effect.succeed({ size: 20, mtimeMs: 0, isFile: true, isDirectory: false }),
          readText: (path) => Effect.succeed(texts[path] ?? ""),
        },
        asSpelled,
      ),
    );
    expect(result).toBeNull();
  },
);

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
  commonDir: "/repo.git",
  containerCommonDir: "/repo.git",
  gitFileContent: null,
};

const translated = {
  commonDir: "C:\\Users\\u\\repo\\.git",
  containerCommonDir: "/mnt/c/Users/u/repo/.git",
  gitFileContent: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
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
  const additions = worktreeGitMounts(target, translated);
  // Then authored overlay isolation wins over automatic Git support.
  expect(additions).toEqual([]);
});

/** A repository with one linked worktree, laid out as `git worktree add` writes it. */
const linkWorktree = async (repo: string, id: string, worktree: string) => {
  const gitDir = join(repo, ".git", "worktrees", id);
  await Bun.write(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await Bun.write(join(gitDir, "HEAD"), `ref: refs/heads/${id}\n`);
  await Bun.write(join(gitDir, "commondir"), "../..\n");
  await Bun.write(join(gitDir, "gitdir"), `${join(worktree, ".git")}\n`);
  await Bun.write(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  return gitDir;
};

const withFolder = async (body: (root: string) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-git-host-")));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const readFrom = async (app: string, physicalPath?: (path: string) => string) => {
  const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  return Effect.runPromise(readGitDirectories(join(app, ".git"), "/app", fs, physicalPath));
};

test("a cached plan is not reused once the repository stops listing the worktree", () =>
  withFolder(async (root) => {
    // Given a cached plan recording a listed worktree's repository.
    const app = join(root, "app");
    const gitDir = await linkWorktree(join(root, "repo"), "app", app);
    const common = join(root, "repo", ".git");
    const directories = await readFrom(app);
    expect(directories).toEqual({ commonDir: common, containerCommonDir: common, gitFileContent: null });
    const plan = makeExecutableAppPlanFixture({
      id: AppId.make("git-cache"),
      name: "git-cache",
      slug: "git-cache",
      root: AbsolutePath.make(app),
      provider: ProviderId.make("lando"),
      services: {},
    });
    const input = { cacheRoot: join(root, "cache"), appName: plan.name, appRoot: app, key: "git-cache" };
    const fileSystem = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
    await Effect.runPromise(
      writeCachedAppPlan({
        ...input,
        plan,
        gitHostChecks: [{ path: join(app, ".git"), target: "/app", directories }],
      }).pipe(Effect.provide(Cache.layer)),
    );
    expect(await Effect.runPromise(readCachedAppPlan({ ...input, fileSystem }))).not.toBeNull();
    // When the repository records the worktree in another folder.
    await Bun.write(join(gitDir, "gitdir"), `${join(root, "elsewhere", ".git")}\n`);
    // Then the old mount decision cannot be reused.
    expect(await Effect.runPromise(readCachedAppPlan({ ...input, fileSystem }))).toBeNull();
  }));

// Each case is a gitfile or folder a container with a writable app mount could leave behind. `victim` is
// another repository on the host, with its own worktree at `theirs`.
test.each<[string, (host: { app: string; own: string; victim: string; theirs: string }) => Promise<unknown>]>(
  [
    [
      "another repository's worktree directory",
      ({ app, victim }) => Bun.write(join(app, ".git"), `gitdir: ${victim}/.git/worktrees/theirs\n`),
    ],
    [
      "another repository's Git directory",
      ({ app, victim }) => Bun.write(join(app, ".git"), `gitdir: ${victim}/.git\n`),
    ],
    [
      "a Git directory built in the app root whose commondir leaves it",
      async ({ app, victim }) => {
        await Bun.write(join(app, "fake/worktrees/app/HEAD"), "ref: refs/heads/main\n");
        await Bun.write(join(app, "fake/worktrees/app/gitdir"), `${app}/.git\n`);
        await Bun.write(join(app, "fake/worktrees/app/commondir"), `${victim}/.git\n`);
        await Bun.write(join(app, ".git"), "gitdir: fake/worktrees/app\n");
      },
    ],
    [
      "a repository link in the app root",
      async ({ app, victim }) => {
        await symlink(join(victim, ".git"), join(app, "fake"));
        await Bun.write(join(app, ".git"), "gitdir: fake/worktrees/theirs\n");
      },
    ],
    [
      "a worktrees link in the app root",
      async ({ app, victim }) => {
        await mkdir(join(app, "fake"));
        await symlink(join(victim, ".git", "worktrees"), join(app, "fake", "worktrees"));
        await Bun.write(join(app, "fake", "HEAD"), "ref: refs/heads/main\n");
        await Bun.write(join(app, ".git"), "gitdir: fake/worktrees/theirs\n");
      },
    ],
    [
      "a .git that links to another worktree's gitfile",
      async ({ app, theirs }) => {
        await rm(join(app, ".git"));
        await symlink(join(theirs, ".git"), join(app, ".git"));
      },
    ],
    [
      "its own commondir rewritten to another repository",
      ({ own, victim }) => Bun.write(join(own, "commondir"), `${victim}/.git\n`),
    ],
    [
      "its own worktree entry replaced by a link to another repository's",
      async ({ own, victim }) => {
        await rm(own, { recursive: true });
        await symlink(join(victim, ".git", "worktrees", "theirs"), own);
      },
    ],
  ],
)("a container cannot get another repository mounted through %s", (_case, tamper) =>
  withFolder(async (root) => {
    const app = join(root, "app");
    const victim = join(root, "victim");
    const theirs = join(root, "theirs");
    const own = await linkWorktree(join(root, "repo"), "app", app);
    await linkWorktree(victim, "theirs", theirs);
    expect(await readFrom(app)).toMatchObject({ commonDir: join(root, "repo", ".git") });
    await tamper({ app, own, victim, theirs });
    expect(await readFrom(app)).toBeNull();
  }),
);

test.each(["stale record", "folder link"])(
  "a link at the folder another repository records does not make the app that worktree (%s)",
  (kind) =>
    withFolder(async (root) => {
      // Given another repository whose worktree was once in a folder a container can write.
      const app = join(root, "app");
      const theirs = await linkWorktree(join(root, "victim"), "wt", join(app, "tmp", "wt"));
      await Bun.write(join(app, ".git"), `gitdir: ${theirs}\n`);
      await rm(join(app, "tmp", "wt"), { recursive: true });
      // When a container links that folder to the app root.
      if (kind === "folder link") await symlink("..", join(app, "tmp", "wt"));
      expect(await readFrom(app)).toBeNull();
    }),
);

test.each<[string, (repository: string) => Promise<unknown>]>([
  ["its repository", async () => {}],
  // A container that has the repository mounted can delete files in it, but not rename the mounted folder.
  ["a repository without its HEAD", (repository) => rm(join(repository, "HEAD"))],
])("a repository built inside %s is not mounted", (_case, prepare) =>
  withFolder(async (root) => {
    // Given a listed worktree, so its containers can write the real repository.
    const app = join(root, "app");
    await linkWorktree(join(root, "repo"), "app", app);
    const real = join(root, "repo", ".git");
    // When one builds a second repository in there that lists the app too.
    const fake = join(real, "x");
    await Bun.write(join(fake, "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(fake, "worktrees/app/HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(fake, "worktrees/app/commondir"), "../..\n");
    await Bun.write(join(fake, "worktrees/app/gitdir"), `${join(app, ".git")}\n`);
    await Bun.write(join(app, ".git"), `gitdir: ${fake}/worktrees/app\n`);
    await prepare(real);
    expect(await readFrom(app)).toBeNull();
  }),
);

test("a repository inside a bare repository is not mounted", () =>
  withFolder(async (root) => {
    const app = join(root, "app");
    await linkWorktree(join(root, "bare", "x"), "app", app);
    expect(await readFrom(app)).not.toBeNull();
    await Bun.write(join(root, "bare", "HEAD"), "ref: refs/heads/main\n");
    expect(await readFrom(app)).toBeNull();
  }));

test("an app opened through a link matches a record of either spelling", () =>
  withFolder(async (root) => {
    // Given a worktree below a linked parent.
    const app = join(root, "disk", "app");
    const gitDir = await linkWorktree(join(root, "repo"), "app", app);
    await symlink(join(root, "disk"), join(root, "home"));
    const linked = join(root, "home", "app");
    // Then the physical path git records matches, and so does the path Lando was given.
    expect(await readFrom(linked)).not.toBeNull();
    await Bun.write(join(gitDir, "gitdir"), `${join(linked, ".git")}\n`);
    expect(await readFrom(linked)).not.toBeNull();
    // Another spelling of the same folder counts as a different one until git repairs it.
    expect(await readFrom(app)).toBeNull();
  }));

test.each([
  ["case", "Shop", "shop"],
  ["Unicode normalization", "caf\u00e9", "cafe\u0301"],
])("a record that differs only in %s matches where the disk ignores it", (_case, recorded, stored) =>
  withFolder(async (root) => {
    const app = join(root, stored);
    const gitDir = await linkWorktree(join(root, "repo"), "app", app);
    await Bun.write(join(gitDir, "gitdir"), `${join(root, recorded, ".git")}\n`);
    // A macOS disk opens either spelling and reports the stored one.
    const physicalPath = (path: string) => (path === join(root, recorded) ? app : path);
    expect(await readFrom(app, physicalPath)).not.toBeNull();
    // A disk that tells them apart has no such folder, or a different one.
    expect(await readFrom(app)).toBeNull();
    await mkdir(join(root, recorded));
    expect(await readFrom(app)).toBeNull();
  }),
);

test.each([
  ["case", "Shop", "shop"],
  ["Unicode normalization", "caf\u00e9", "cafe\u0301"],
])(
  "a gitfile that differs from its Git directory only in %s matches where the disk ignores it",
  (_case, spelled, stored) =>
    withFolder(async (root) => {
      const app = join(root, "app");
      const worktrees = join(root, "repo", ".git", "worktrees");
      const gitDir = await linkWorktree(join(root, "repo"), stored, app);
      // A disk that ignores the difference opens either spelling. Here a link does, and reports the stored one too.
      await symlink(gitDir, join(worktrees, spelled));
      await Bun.write(join(app, ".git"), `gitdir: ${join(worktrees, spelled)}\n`);
      expect(await readFrom(app)).toMatchObject({ containerCommonDir: join(root, "repo", ".git") });
      // Another name for the same directory is a link the container may not be able to follow.
      await symlink(gitDir, join(worktrees, "other"));
      await Bun.write(join(app, ".git"), `gitdir: ${join(worktrees, "other")}\n`);
      expect(await readFrom(app)).toBeNull();
    }),
);

test("a Git directory built entirely in the app root is not mounted", () =>
  withFolder(async (root) => {
    const app = join(root, "app");
    await linkWorktree(join(app, "nested"), "app", app);
    expect(await readFrom(app)).toBeNull();
  }));

test("a worktree reached through a linked folder mounts the repository's physical directory", () =>
  withFolder(async (root) => {
    // Given a repository whose parent folder is a link, and a gitfile that spells the link.
    await linkWorktree(join(root, "disk", "repo"), "app", join(root, "app"));
    await symlink(join(root, "disk"), join(root, "home"));
    const spelled = join(root, "home", "repo", ".git");
    await Bun.write(join(root, "app", ".git"), `gitdir: ${spelled}/worktrees/app\n`);
    // Then the source is physical and the container path is the one git reads.
    expect(await readFrom(join(root, "app"))).toEqual({
      commonDir: join(root, "disk", "repo", ".git"),
      containerCommonDir: spelled,
      gitFileContent: null,
    });
  }));

test("a worktree folder moved by hand warns until git worktree repair", () =>
  withFolder(async (root) => {
    // Given a worktree made by git itself.
    const git = async (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd,
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    };
    const repo = join(root, "repo");
    const app = join(root, "app");
    await mkdir(repo);
    await git(repo, "init", "-q", "-b", "main");
    await git(
      repo,
      "-c",
      "user.name=a",
      "-c",
      "user.email=a@b",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "one",
    );
    await git(repo, "worktree", "add", "-q", "-b", "app", app);
    const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
    const warnings = (folder: string) => {
      const mounts = service.mounts.map((mount) =>
        mount.type === "bind" ? { ...mount, source: folder } : mount,
      );
      return Effect.runPromise(
        unlistedWorktreeWarnings(
          {
            id: AppId.make("moved"),
            services: { [service.name]: makeServicePlanFixture({ ...service, mounts }) },
          },
          fs,
        ),
      );
    };
    expect(await readFrom(app)).toMatchObject({ commonDir: join(repo, ".git") });
    expect(await warnings(app)).toEqual([]);
    // When the folder is moved without telling git.
    const moved = join(root, "moved");
    await rename(app, moved);
    // Then nothing is mounted, and the warning names the command that fixes it.
    expect(await readFrom(moved)).toBeNull();
    expect(await warnings(moved)).toMatchObject([
      {
        code: "LANDO_GIT_WORKTREE_UNLISTED",
        remediation: expect.stringContaining("git worktree repair"),
        context: { app: "moved", folder: moved, repository: join(repo, ".git") },
      },
    ]);
    await git(moved, "worktree", "repair");
    expect(await readFrom(moved)).toMatchObject({ commonDir: join(repo, ".git") });
    expect(await warnings(moved)).toEqual([]);
  }));

/** A Windows worktree's metadata, read on any host, on a disk that ignores case. */
const readWindowsWorktree = async (
  gitFile: string,
  { commonDir = "../..\n", recorded = "C:/Users/u/app/.git\n" } = {},
) => {
  const fs = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  const folders = ["C:\\Users\\u\\app", "C:\\Users\\u\\repo\\.git\\worktrees\\app"];
  return Effect.runPromise(
    readGitDirectories(
      "C:\\Users\\u\\app/.git",
      "/app",
      {
        ...fs,
        stat: (path) =>
          path.endsWith("HEAD") && path !== "C:\\Users\\u\\repo\\.git\\HEAD"
            ? Effect.fail(new FileNotFoundError({ path, message: "missing", remediation: "None." }))
            : Effect.succeed({ size: 20, mtimeMs: 0, isFile: true, isDirectory: false }),
        readText: (path) =>
          Effect.succeed(
            path.endsWith("commondir") ? commonDir : path.endsWith("gitdir") ? recorded : gitFile,
          ),
      },
      (path) => folders.find((folder) => folder.toLowerCase() === path.toLowerCase()) ?? path,
    ),
  );
};

// The two spellings Git for Windows writes: by default, and with `--relative-paths`.
test.each([
  {
    gitFile: "gitdir: C:/Users/u/repo/.git/worktrees/app\n",
    recorded: "c:/users/U/App/.git\n",
    containerCommonDir: "/mnt/c/Users/u/repo/.git",
    gitFileContent: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
  },
  // A folder renamed only in case: the disk ignores it, but the container's copy uses the stored name.
  {
    gitFile: "gitdir: C:/Users/u/repo/.git/worktrees/App\n",
    recorded: "C:/Users/u/app/.git\n",
    containerCommonDir: "/mnt/c/Users/u/repo/.git",
    gitFileContent: "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n",
  },
  {
    gitFile: "gitdir: ../repo/.git/worktrees/app\n",
    recorded: "../../../../app/.git\n",
    containerCommonDir: "/repo/.git",
    gitFileContent: null,
  },
])("resolves the Windows gitfile $gitFile", async ({ gitFile, recorded, ...container }) => {
  expect(await readWindowsWorktree(gitFile, { recorded })).toEqual({
    commonDir: "C:\\Users\\u\\repo\\.git",
    ...container,
  });
});

const listed = "gitdir: C:/Users/u/repo/.git/worktrees/app\n";
test.each([
  ["backslashes", "gitdir: C:\\Users\\u\\repo\\.git\\worktrees\\app\n", {}],
  ["a UNC share", "gitdir: //server/share/repo/.git/worktrees/app\n", {}],
  ["a path without a drive", "gitdir: /mnt/c/Users/u/repo/.git/worktrees/app\n", {}],
  ["a drive-relative path", "gitdir: C:repo/.git/worktrees/app\n", {}],
  ["a drive root", "gitdir: C:/\n", { commonDir: "." }],
  ["an absolute commondir", listed, { commonDir: "C:/Users/u/repo/.git\n" }],
  ["another worktree", listed, { recorded: "C:/Users/u/other/.git\n" }],
])("mounts nothing for Windows metadata naming %s", async (_case, gitFile, metadata) => {
  expect(await readWindowsWorktree(gitFile, metadata)).toBeNull();
});

test("shadows a gitfile container git cannot follow with a read-only file", () => {
  expect(worktreeGitMounts(service, translated)).toEqual([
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

test("sync leaves a gitfile to the copy mounted over it, and every verifier agrees", () => {
  // Given a synchronized Windows worktree whose author included .git.
  const app = serviceAppMount(service);
  if (app === undefined) throw new Error("Expected an app mount");
  const bind = { ...app, realization: "accelerated" as const, mountKey: "app-mount", includes: [".git"] };
  const synced = makeServicePlanFixture({ ...service, mounts: [bind] });
  const web = realizeServiceMounts(
    makeServicePlanFixture({
      ...synced,
      mounts: [...synced.mounts, ...worktreeGitMounts(synced, translated)],
    }),
    { ...TestRuntimeProvider.capabilities, bindMountPerformance: "slow" },
  );
  // When its sync sessions are planned.
  const plan = { id: AppId.make("sync"), name: "sync", root: AbsolutePath.make("/app"), extensions: {} };
  const fileSync = collectFileSyncEntries({
    appId: plan.id,
    appRoot: plan.root,
    appName: plan.name,
    serviceName: String(web.name),
    servicePlan: web,
    engineId: "mutagen",
  });
  // Then only the app mount syncs, without the file Lando replaces, and exact verification accepts it.
  expect(fileSync.map(({ session }) => session.excludes)).toEqual([["/.git"]]);
  expect(hasStructuralFileSyncCoverage({ ...plan, services: { [web.name]: web }, fileSync })).toBe(true);
});
