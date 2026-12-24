import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import {
  LandofileShape,
  type MountPlan,
  PortablePath,
  type ProviderCapabilities,
  ServiceName,
  bindSyncIgnores,
  hasStructuralFileSyncCoverage,
  serviceAppMount,
} from "@lando/sdk/schema";
import { FileSystem, PathsService } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as Cache from "../../src/cache/service.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
import {
  addScratchCwdMount,
  isolateScratchMounts,
  rebindScratchAppMounts,
} from "../../src/scratch-app/mount-isolation.ts";
import * as EventServiceLayer from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

const planAt = (
  root: string,
  appMount: {
    readonly excludes?: readonly string[];
    readonly includes?: readonly string[];
    readonly readOnly?: boolean;
  },
  capabilities: ProviderCapabilities = TestRuntimeProvider.capabilities,
  service: { readonly mounts?: readonly unknown[]; readonly storage?: readonly unknown[] } = {},
  hostReads: string[] = [],
  kind: "user" | "scratch" = "user",
) => {
  const landofile = literalTestLandofile(
    Schema.decodeUnknownSync(LandofileShape)({
      name: "gitapp",
      runtime: 4,
      services: {
        web: {
          type: "compose",
          image: "alpine",
          home: false,
          ...service,
          appMount: { target: "/app", ...appMount },
        },
      },
    }),
    root,
  );
  return Effect.runPromise(
    planWithCapabilities(landofile, capabilities, { kind }).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              PluginRegistryLayer.layer,
              FileSyncResolver.layerWithEngine(
                { ...TestFileSyncEngine, id: "mutagen" },
                { platform: ["linux", "darwin", "win32"] },
              ),
              Cache.layer,
              Layer.effect(
                FileSystem,
                Effect.map(FileSystem, (fs) => ({
                  ...fs,
                  stat: (path) => {
                    hostReads.push(path);
                    return fs.stat(path);
                  },
                })),
              ).pipe(Layer.provide(BunFileSystem.layer)),
              Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", home: root, env: {} })),
            ),
          ),
        ),
      ),
    ),
  );
};

const slowBinds: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  bindMountPerformance: "slow",
  fileSyncTargets: "prepared-volume",
};

const head = (dir: string) => Bun.write(join(dir, "HEAD"), "ref: refs/heads/main\n");

const gitBind = (source: string, target: string, readOnly = false): MountPlan => ({
  type: "bind",
  origin: "derived",
  source,
  target: PortablePath.make(target),
  readOnly,
  createHostPath: false,
  realization: "passthrough",
});

test.each(["nested", "external", "no-commondir"] as const)(
  "binds relative in-tree worktree Git metadata at /app-relative targets (%s)",
  async (kind) => {
    // Given a gitfile with relative gitdir and, when present, relative commondir.
    const root = await mkdtemp(join(tmpdir(), "lando-worktree-"));
    try {
      const commonDir = join(root, "shared.git");
      const gitDir = kind === "nested" ? join(commonDir, "worktrees", "app") : join(root, "metadata");
      await mkdir(gitDir, { recursive: true });
      await head(gitDir);
      await head(commonDir);
      await Bun.write(
        join(root, ".git"),
        `gitdir: ${kind === "nested" ? "shared.git/worktrees/app" : "metadata"}\n`,
      );
      if (kind !== "no-commondir")
        await Bun.write(join(gitDir, "commondir"), kind === "nested" ? "../..\n" : "../shared.git\n");
      // When planning a native app mount.
      const plan = await planAt(root, {});
      const web = plan.services[ServiceName.make("web")];
      // Then host sources bind at the paths git resolves from /app, with no sync or Git shadow.
      expect(
        web?.mounts.filter(
          (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
        ),
      ).toEqual(
        {
          nested: [gitBind(commonDir, "/app/shared.git")],
          external: [gitBind(gitDir, "/app/metadata"), gitBind(commonDir, "/app/shared.git")],
          "no-commondir": [gitBind(gitDir, "/app/metadata")],
        }[kind],
      );
      expect(plan.fileSync).toEqual([]);
      expect(plan.stores.some((store) => store.name.includes("-app-git-"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("binds a relative submodule gitdir at the container-resolved path", async () => {
  // Given a submodule checkout whose gitfile points into the superproject's .git/modules.
  const root = await mkdtemp(join(tmpdir(), "lando-submodule-"));
  try {
    const appRoot = join(root, "super", "sub");
    const moduleDir = join(root, "super", ".git", "modules", "sub");
    await mkdir(appRoot, { recursive: true });
    await head(moduleDir);
    await Bun.write(join(appRoot, ".git"), "gitdir: ../.git/modules/sub\n");
    // When planning a native app mount at /app.
    const plan = await planAt(appRoot, {});
    // Then the host module dir is the source and git's /app-relative resolution is the target.
    expect(
      plan.services[ServiceName.make("web")]?.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([gitBind(moduleDir, "/.git/modules/sub")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("binds a relative worktree common dir at the container-resolved path", async () => {
  // Given `git worktree add` with relative paths: ../main/.git/worktrees/feature plus commondir ../..
  const root = await mkdtemp(join(tmpdir(), "lando-relative-worktree-"));
  try {
    const appRoot = join(root, "feature");
    const commonDir = join(root, "main", ".git");
    const gitDir = join(commonDir, "worktrees", "feature");
    await mkdir(appRoot, { recursive: true });
    await head(gitDir);
    await head(commonDir);
    await Bun.write(join(gitDir, "commondir"), "../..\n");
    await Bun.write(join(appRoot, ".git"), "gitdir: ../main/.git/worktrees/feature\n");
    // When planning a native app mount at /app.
    const plan = await planAt(appRoot, {});
    // Then only the common dir binds, at /main/.git, where git looks from /app.
    expect(
      plan.services[ServiceName.make("web")]?.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([gitBind(commonDir, "/main/.git")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read-only app mounts get read-only Git binds", async () => {
  // Given an absolute worktree gitfile and a read-only app mount.
  const root = await mkdtemp(join(tmpdir(), "lando-ro-worktree-"));
  try {
    const commonDir = join(root, "repo.git");
    const gitDir = join(commonDir, "worktrees", "app");
    await head(gitDir);
    await head(commonDir);
    await Bun.write(join(gitDir, "commondir"), "../..\n");
    await Bun.write(join(root, "app", ".git"), `gitdir: ${gitDir}\n`);
    // When planning.
    const plan = await planAt(join(root, "app"), { readOnly: true });
    // Then the same-path metadata bind inherits the app mount's read-only intent.
    expect(
      plan.services[ServiceName.make("web")]?.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([gitBind(commonDir, commonDir, true)]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an authored mount at the Git destination suppresses the derived bind", async () => {
  // Given an authored read-only volume where the common dir would be mounted.
  const root = await mkdtemp(join(tmpdir(), "lando-authored-git-"));
  try {
    const commonDir = join(root, "main", ".git");
    const gitDir = join(commonDir, "worktrees", "feature");
    await mkdir(join(root, "feature"), { recursive: true });
    await head(gitDir);
    await head(commonDir);
    await Bun.write(join(gitDir, "commondir"), "../..\n");
    await Bun.write(join(root, "feature", ".git"), "gitdir: ../main/.git/worktrees/feature\n");
    // When planning.
    const plan = await planAt(join(root, "feature"), {}, TestRuntimeProvider.capabilities, {
      mounts: [{ type: "volume", target: "/main/.git", readOnly: true }],
    });
    // Then only the authored mount occupies that destination.
    const mounts = plan.services[ServiceName.make("web")]?.mounts ?? [];
    expect(mounts.filter((mount) => mount.target === "/main/.git")).toHaveLength(1);
    expect(mounts.some((mount) => mount.type === "bind" && mount.source === commonDir)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["directory", "malformed", "empty", "windows", "root", "etc", "non-git"] as const)(
  "skips Git metadata mounts for %s",
  async (kind) => {
    // Given a normal checkout or an unusable gitfile.
    const root = await mkdtemp(join(tmpdir(), "lando-git-skip-"));
    try {
      if (kind === "directory") await mkdir(join(root, ".git"));
      else
        await Bun.write(
          join(root, ".git"),
          {
            malformed: "not a gitfile",
            empty: "gitdir:\n",
            windows: "gitdir: C:\\repo\\.git\n",
            root: "gitdir: /\n",
            etc: "gitdir: /etc\n",
            "non-git": `gitdir: ${root}\n`,
          }[kind],
        );
      // When planning native binds.
      const plan = await planAt(root, {});
      // Then .git stays visible without a metadata bind or empty overlay.
      expect(
        plan.services[ServiceName.make("web")]?.mounts.filter(
          (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
        ),
      ).toEqual([]);
      expect(plan.stores.some((store) => store.name.includes("-app-git-"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("includes removes both overlay and sync ignores while files never shadow", async () => {
  // Given authored excludes (a file and two dirs) with one dir included back.
  const root = await mkdtemp(join(tmpdir(), "lando-sync-policy-"));
  try {
    await Bun.write(join(root, "some-file"), "file");
    await Bun.write(join(root, ".git"), "gitdir: /shared/repo.git/worktrees/app\n");
    // When planning an accelerated mount.
    const plan = await planAt(
      root,
      {
        excludes: ["some-file", "vendor", "cache"],
        includes: ["vendor"],
      },
      {
        ...TestRuntimeProvider.capabilities,
        bindMountPerformance: "slow",
        fileSyncTargets: "prepared-volume",
      },
    );
    const web = plan.services[ServiceName.make("web")];
    // Then ignores retain files, included vendor is absent, and only cache shadows.
    expect(plan.fileSync[0]?.session.excludes).toEqual(["some-file", "cache", ".git"]);
    if (web === undefined) throw new Error("Expected planned web service");
    const bind = serviceAppMount(web);
    if (bind === undefined) throw new Error("Expected app bind");
    expect(plan.fileSync[0]?.session.excludes).toEqual(bindSyncIgnores(web, bind));
    expect(
      web?.mounts
        .filter((mount) => mount.type === "volume")
        .map((mount) => String(mount.target))
        .sort(),
    ).toEqual(["/app/cache"]);
    expect(
      web?.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "derives ignores from finalized storage with authored overlay=%s",
  async (overlay) => {
    // Given no type presets and optionally an explicitly authored storage overlay.
    const root = await mkdtemp(join(tmpdir(), "lando-storage-sync-"));
    try {
      // When planning an accelerated service with no authored excludes.
      const plan = await planAt(
        root,
        {},
        {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow",
          fileSyncTargets: "prepared-volume",
        },
        overlay ? { storage: ["/app/node_modules", "/app/public/uploads"] } : {},
      );
      // Then storage-only paths join the fixed Git ignore.
      const web = plan.services[ServiceName.make("web")];
      if (web === undefined) throw new Error("Expected planned web service");
      expect(plan.fileSync[0]?.session.excludes).toEqual(
        overlay ? ["node_modules", "public/uploads", ".git"] : [".git"],
      );
      const bind = serviceAppMount(web);
      if (bind === undefined) throw new Error("Expected app bind");
      expect(plan.fileSync[0]?.session.excludes).toEqual(bindSyncIgnores(web, bind));
      expect(
        web.mounts.filter((mount) => mount.type === "volume" && mount.target === "/app/node_modules"),
      ).toHaveLength(overlay ? 1 : 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("including Git cancels its fixed ignore without creating an overlay", async () => {
  // Given an included Git directory.
  const root = await mkdtemp(join(tmpdir(), "lando-sync-only-"));
  try {
    await mkdir(join(root, ".git"));
    // When planning slow binds.
    const plan = await planAt(
      root,
      { includes: [".git"] },
      {
        ...TestRuntimeProvider.capabilities,
        bindMountPerformance: "slow",
        fileSyncTargets: "prepared-volume",
      },
    );
    // Then Git is synchronized without a shadow.
    expect(plan.fileSync[0]?.session.excludes).toEqual([]);
    expect(
      plan.services[ServiceName.make("web")]?.mounts.some(
        (mount) => mount.type === "volume" && mount.target === "/app/.git",
      ),
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** A linked worktree at `app` whose Git directory is `common`, both below `root`. */
const linkWorktree = async (root: string, common: string) => {
  const gitDir = join(root, common, "worktrees", "app");
  await head(gitDir);
  await head(join(root, common));
  await Bun.write(join(gitDir, "commondir"), "../..\n");
  await mkdir(join(root, "app"), { recursive: true });
  await Bun.write(join(root, "app", ".git"), `gitdir: ${gitDir}\n`);
  return { app: join(root, "app"), commonDir: join(root, common), gitDir };
};

const planWeb = async (...input: Parameters<typeof planAt>) => {
  const plan = await planAt(...input);
  const web = plan.services[ServiceName.make("web")];
  const bind = web === undefined ? undefined : serviceAppMount(web);
  if (web === undefined || bind === undefined) throw new Error("Expected an app mount");
  const additions = web.mounts.filter((mount) => mount.type !== "volume" && mount !== bind);
  return { plan, web, bind, additions };
};

test("an accelerated worktree that includes Git gets its Git directory beside the synced gitfile", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-synced-worktree-"));
  try {
    // Given a worktree whose Git directory lies outside the project.
    const { app, commonDir } = await linkWorktree(root, "repo.git");
    // When the author includes .git in a synchronized app mount.
    const { plan, web, bind, additions } = await planWeb(app, { includes: [".git"] }, slowBinds);
    // Then the directory is an ordinary bind, and the app mount is still the only sync session.
    expect(bind.realization).toBe("accelerated");
    expect(additions).toEqual([gitBind(commonDir, commonDir)]);
    expect(plan.fileSync.map(({ session }) => session.excludes)).toEqual([[]]);
    expect(plan.fileSync[0]?.session.excludes).toEqual(bindSyncIgnores(web, bind));
    expect(hasStructuralFileSyncCoverage(plan)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Git directory inside a synced project is mounted and left out of its sync", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-synced-bare-"));
  try {
    // Given a project whose own gitfile names a directory in the project.
    await head(join(root, ".bare"));
    await Bun.write(join(root, ".git"), "gitdir: ./.bare\n");
    // When the author includes .git in a synchronized app mount.
    const { plan, web, bind, additions } = await planWeb(root, { includes: [".git"] }, slowBinds);
    // Then the mounted directory and the sync session do not both own the same files.
    expect(additions).toEqual([gitBind(join(root, ".bare"), "/app/.bare")]);
    expect(plan.fileSync.map(({ session }) => session.excludes)).toEqual([[".bare"]]);
    expect(plan.fileSync[0]?.session.excludes).toEqual(bindSyncIgnores(web, bind));
    expect(hasStructuralFileSyncCoverage(plan)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a synced worktree without included Git gets no Git mounts and no Git host reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-synced-default-"));
  try {
    const { app } = await linkWorktree(root, "repo.git");
    const hostReads: string[] = [];
    const { plan, additions } = await planWeb(app, {}, slowBinds, {}, hostReads);
    expect(additions).toEqual([]);
    expect(plan.fileSync.map(({ session }) => session.excludes)).toEqual([[".git"]]);
    expect(hostReads.filter((path) => path.startsWith(root) && path.includes("git"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("moving a synced worktree's Git directory replans its mounts instead of reusing the cached plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-synced-cache-"));
  try {
    // Given a cached plan for a synchronized worktree that includes .git.
    const { app, commonDir } = await linkWorktree(root, "repo.git");
    const first = await planWeb(app, { includes: [".git"] }, slowBinds);
    expect(first.additions).toEqual([gitBind(commonDir, commonDir)]);
    // When only its gitfile changes.
    const moved = await linkWorktree(root, "moved.git");
    const second = await planWeb(app, { includes: [".git"] }, slowBinds);
    // Then the new directory is mounted.
    expect(second.additions).toEqual([gitBind(moved.commonDir, moved.commonDir)]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["full", "cwd", "baked fork", "cwd bind"] as const)(
  "a scratch of a worktree on a slow provider mounts its files directly (%s)",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "lando-scratch-worktree-"));
    try {
      // Given a worktree planned as a scratch where a user app would accelerate.
      const { app, commonDir } = await linkWorktree(root, "repo.git");
      const shared = join(root, "shared");
      await mkdir(shared);
      await mkdir(
        scratchPathsFor(makeLandoPaths({ platform: "linux", home: app, env: {} }).scratchDir, "gitapp").root,
        { recursive: true },
      );
      const plan = await planAt(app, { excludes: ["node_modules"] }, slowBinds, {}, [], "scratch");
      // When each start mode settles its mounts.
      const started = await (async () => {
        switch (mode) {
          case "full":
            return Effect.runPromise(
              isolateScratchMounts(plan, false, app).pipe(Effect.provide(EventServiceLayer.layer)),
            );
          case "baked fork":
            return Effect.runPromise(
              isolateScratchMounts(plan, true, app).pipe(Effect.provide(EventServiceLayer.layer)),
            );
          case "cwd":
            return rebindScratchAppMounts(plan, app, app);
          case "cwd bind":
            return addScratchCwdMount(plan, PortablePath.make("/srv/site"), shared);
          default:
            return mode satisfies never;
        }
      })();
      const mounts = started?.services[ServiceName.make("web")]?.mounts ?? [];
      const at = (target: string) => mounts.find((mount) => mount.target === target);
      // Then nothing waits for a sync session, and /app holds that mode's files with its overlay.
      expect(started?.fileSync).toEqual([]);
      expect(mounts.filter((mount) => mount.type === "bind" && mount.realization === "accelerated")).toEqual(
        [],
      );
      if (mode === "baked fork") {
        expect(at("/app")).toBeUndefined();
        expect(at("/app/node_modules")).toBeUndefined();
      } else {
        expect(at("/app")).toMatchObject({ type: "bind", source: app });
        expect(at("/app/node_modules")).toMatchObject({ type: "volume", origin: "derived" });
        expect(at(commonDir)).toMatchObject({ type: "bind", source: commonDir });
      }
      if (mode === "cwd bind") expect(at("/srv/site")).toMatchObject({ type: "bind", source: shared });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
