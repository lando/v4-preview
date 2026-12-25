import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { FileIoError, FileNotFoundError, FilePermissionError } from "@lando/sdk/errors";
import { LandofileShape, PortablePath, ServiceName, serviceAppMount } from "@lando/sdk/schema";
import { CacheService, FileSystem, PathsService } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as AppCacheService from "../../src/cache/service.ts";
import { canShadowHostPath } from "../../src/planner/shadow-host-checks.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

const planAppMount = async (appMount: { readonly includes: string[]; readonly excludes: string[] }) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-planner-shadow-"));
  try {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "shadowapp",
      runtime: 4,
      services: {
        web: { type: "compose", image: "alpine", home: false, appMount: { target: "/app", ...appMount } },
      },
    });
    const planner = AppPlannerLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          BunFileSystem.layer,
          Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", home: appRoot, env: {} })),
        ),
      ),
    );
    return await Effect.runPromise(
      planWithCapabilities(literalTestLandofile(landofile, appRoot), TestRuntimeProvider.capabilities).pipe(
        Effect.provide(planner),
      ),
    );
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

test.each([
  ["vendor", "vendor/"],
  ["vendor/", "./vendor"],
  ["vendor/", "vendor/"],
])("plans one canonical shadow for equivalent authored excludes %j", async (first, second) => {
  // Given equivalent authored spellings of one vendor exclude.
  // When the production planner assembles the app.
  const appPlan = await planAppMount({
    includes: [],
    excludes: [first, second],
  });

  // Then canonical identity produces exactly one store and one mount.
  const store = "lando-shadowapp--web--shadow--app-vendor-64784057";
  expect(appPlan.stores).toEqual([{ name: store, scope: "service", kind: "data" }]);
  expect(
    appPlan.services[ServiceName.make("web")]?.mounts.filter((mount) => mount.type === "volume"),
  ).toEqual([
    {
      type: "volume",
      store,
      target: PortablePath.make("/app/vendor"),
      readOnly: false,
      origin: "derived",
      initialization: { owner: "user", mode: 0o755 },
    },
  ]);
});

test("an include cancels every spelling of the exclude it names", async () => {
  // Given an include and an exclude that name the same directory differently.
  // When the production planner assembles the app.
  const appPlan = await planAppMount({
    includes: ["./vendor/"],
    excludes: ["vendor/"],
  });

  // Then the include wins: no shadow store or volume is planned for that directory.
  expect(appPlan.stores).toEqual([]);
  expect(
    appPlan.services[ServiceName.make("web")]?.mounts.filter((mount) => mount.type === "volume"),
  ).toEqual([]);
});

test.each([
  [new FileNotFoundError({ message: "missing", path: "/app/missing" }), true],
  [
    new FileIoError({
      message: "parent is file",
      path: "/app/file/child",
      cause: { code: "ENOTDIR" },
      remediation:
        "Ensure `/app/file/child` exists and is readable/writable by this user, then re-run the command.",
    }),
    false,
  ],
  [new FilePermissionError({ message: "denied", path: "/app/private", cause: { code: "EACCES" } }), true],
  [
    new FileIoError({
      message: "io",
      path: "/app/io",
      cause: { code: "EIO" },
      remediation: "Ensure `/app/io` exists and is readable/writable by this user, then re-run the command.",
    }),
    true,
  ],
] as const)("preserves shadow eligibility for stat failure %j", async (error, expected) => {
  // Given the real filesystem service with only stat failing at its boundary.
  const fileSystem = await Effect.runPromise(Effect.provide(FileSystem, BunFileSystem.layer));
  // When checking eligibility against that failure.
  const shadowed = await Effect.runPromise(
    canShadowHostPath(error.path, {
      ...fileSystem,
      stat: () => Effect.fail(error),
    }),
  );
  // Then only ENOTDIR prevents a shadow.
  expect(shadowed).toBe(expected);
});

test.each(["gitfile", "directory", "file", "directory-link", "file-link", "file-parent"] as const)(
  "plans only directory-compatible shadows when the host contains a %s",
  async (kind) => {
    // Given real excluded host entries, including a missing dependency directory.
    const appRoot = await mkdtemp(join(tmpdir(), "lando-shadow-host-"));
    try {
      const exclude = kind === "gitfile" || kind === "directory" ? ".git" : "authored";
      const path = join(appRoot, exclude);
      switch (kind) {
        case "directory":
          await mkdir(path);
          break;
        case "directory-link":
          await mkdir(join(appRoot, "actual"));
          await symlink(join(appRoot, "actual"), path);
          break;
        case "file-link":
          await Bun.write(join(appRoot, "actual"), "file");
          await symlink(join(appRoot, "actual"), path);
          break;
        case "gitfile":
        case "file":
        case "file-parent":
          await Bun.write(path, "gitdir: /elsewhere/.git/worktrees/x\n");
          break;
      }
      const effectiveExclude = kind === "file-parent" ? `${exclude}/child` : exclude;
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "shadowapp",
        runtime: 4,
        services: {
          web: {
            type: "compose",
            image: "alpine",
            home: false,
            appMount: {
              target: "/app",
              excludes: exclude === ".git" ? [] : [effectiveExclude],
            },
          },
        },
      });
      const planner = AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            PluginRegistryLayer.layer,
            FileSyncResolver.layerWithEngine(
              { ...TestFileSyncEngine, id: "mutagen" },
              { platform: ["linux", "darwin", "win32"] },
            ),
            BunFileSystem.layer,
            Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", home: appRoot, env: {} })),
          ),
        ),
      );

      // When planning with accelerated bind mounts.
      const plan = await Effect.runPromise(
        planWithCapabilities(literalTestLandofile(landofile, appRoot), {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow",
          fileSyncTargets: "prepared-volume",
        }).pipe(Effect.provide(planner)),
      );

      // Then only directories (and missing paths) get volumes, without dropping ignores.
      const web = plan.services[ServiceName.make("web")];
      const shadow = web?.mounts
        .filter((mount) => mount.type === "volume")
        .find((mount) => String(mount.target) === `/app/${effectiveExclude}`);
      const shadowed = kind === "directory-link";
      expect(shadow !== undefined).toBe(shadowed);
      if (shadow !== undefined) expect(plan.stores.some((store) => store.name === shadow.store)).toBe(true);
      if (!shadowed)
        expect(
          plan.stores.some((store) => store.name.includes(kind === "gitfile" ? "app-git-" : "app-authored-")),
        ).toBe(false);
      if (exclude !== ".git")
        expect(serviceAppMount(web ?? { mounts: [] })?.excludes).toContain(effectiveExclude);
      expect(
        web?.mounts.some((mount) => mount.type === "bind" && mount.source === "/elsewhere/.git/worktrees/x"),
      ).toBe(false);
      expect(
        web?.mounts.some(
          (mount) =>
            mount.type === "volume" &&
            String(mount.target) !== `/app/${effectiveExclude}` &&
            String(mount.target).startsWith("/app/"),
        ),
      ).toBe(false);
      expect(plan.fileSync.some(({ session }) => session.excludes.includes(effectiveExclude))).toBe(true);
    } finally {
      await rm(appRoot, { recursive: true, force: true });
    }
  },
);

test("invalidates cached Git mounts when .git changes between directory and gitfile", async () => {
  // Given a cache-enabled planner and a normal checkout.
  const folder = await realpath(await mkdtemp(join(tmpdir(), "lando-shadow-cache-")));
  const appRoot = join(folder, "app");
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  process.env.LANDO_USER_CACHE_ROOT = join(appRoot, "cache");
  try {
    await mkdir(join(appRoot, ".git"), { recursive: true });
    const landofile = literalTestLandofile(
      Schema.decodeUnknownSync(LandofileShape)({
        name: "shadowapp",
        runtime: 4,
        services: { web: { type: "compose", image: "alpine", home: false } },
      }),
      appRoot,
    );
    const cache = await Effect.runPromise(Effect.provide(CacheService, AppCacheService.layer));
    let writes = 0;
    const planner = AppPlannerLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          BunFileSystem.layer,
          Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", home: appRoot, env: {} })),
          Layer.succeed(CacheService, {
            ...cache,
            writeAtomic: (path, bytes) => {
              writes++;
              return cache.writeAtomic(path, bytes);
            },
          }),
        ),
      ),
    );
    const runPlan = () =>
      Effect.runPromise(
        planWithCapabilities(landofile, TestRuntimeProvider.capabilities).pipe(Effect.provide(planner)),
      );
    const first = await runPlan();
    expect(
      first.services[ServiceName.make("web")]?.mounts.some(
        (mount) => mount.type === "volume" && mount.target === "/app/.git",
      ),
    ).toBe(false);
    await runPlan();
    expect(writes).toBe(1);
    const metadata = join(folder, "repo", ".git");
    const gitDir = join(metadata, "worktrees", "app");
    await Bun.write(join(metadata, "HEAD"), "ref: refs/heads/main\n");
    await Bun.write(join(gitDir, "commondir"), "../..\n");
    await Bun.write(join(gitDir, "gitdir"), `${join(appRoot, ".git")}\n`);
    await rm(join(appRoot, ".git"), { recursive: true });
    await Bun.write(join(appRoot, ".git"), `gitdir: ${gitDir}\n`);

    // When the same app is planned after only the host entry changes.
    const second = await runPlan();

    // Then the stale cache is replaced with a Git metadata bind, never a shadow.
    expect(writes).toBe(2);
    expect(
      second.services[ServiceName.make("web")]?.mounts.some(
        (mount) => mount.type === "volume" && mount.target === "/app/.git",
      ),
    ).toBe(false);
    expect(second.stores.some((store) => store.name.includes("app-git-"))).toBe(false);
    expect(second.services[ServiceName.make("web")]?.mounts).toContainEqual({
      type: "bind",
      origin: "derived",
      source: metadata,
      target: PortablePath.make(metadata),
      readOnly: false,
      createHostPath: false,
      realization: "passthrough",
    });
    await runPlan();
    expect(writes).toBe(2);
    await rm(join(appRoot, ".git"));
    await mkdir(join(appRoot, ".git"));
    const third = await runPlan();
    expect(writes).toBe(3);
    expect(
      third.services[ServiceName.make("web")]?.mounts.some(
        (mount) => mount.type === "bind" && mount.source === metadata,
      ),
    ).toBe(false);
  } finally {
    if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    await rm(folder, { recursive: true, force: true });
  }
});
