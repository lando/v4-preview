import { describe, expect, test } from "bun:test";
import type { BindMountPlan, ServiceProjectUser, TmpfsMountPlan, VolumeMountPlan } from "@lando/sdk/schema";
import { PortablePath } from "@lando/sdk/schema";

import { applyVolumeRootInitializations, projectUserVolumeTrees } from "../../src/planner/data-tree.ts";
import { projectUserTmpfsMounts } from "../../src/planner/project-user.ts";

const projectUser: ServiceProjectUser = { name: "www-data", uid: 33, gid: 33 };
const target = (path: string) => PortablePath.make(path);

const volume = (
  path: string,
  store: string,
  origin: "derived" | "authored" = "derived",
): VolumeMountPlan => ({
  type: "volume",
  store,
  target: target(path),
  readOnly: false,
  origin,
});

const bind = (path: string, role?: "app"): BindMountPlan => ({
  type: "bind",
  source: "/host",
  target: target(path),
  readOnly: false,
  realization: "passthrough",
  ...(role === undefined ? {} : { role }),
});

const tmpfs = (options?: string): TmpfsMountPlan => ({
  type: "tmpfs",
  target: target("/tmp"),
  readOnly: false,
  origin: "service",
  ...(options === undefined ? {} : { options }),
});

describe("projectUserVolumeTrees", () => {
  test("leaves a store every writer shares to the writers instead of one project user", () => {
    const cache = {
      ...volume("/var/lib/lando/shared-cache", "lando-cache-shared"),
      origin: "service",
    } as const satisfies VolumeMountPlan;
    const declaredOwnership = [{ target: cache.target, owner: "each-writer" }] as const;
    const trees = projectUserVolumeTrees({
      mounts: [cache],
      cacheStores: new Set(["lando-cache-shared"]),
      declaredOwnership,
      projectUser: { name: "app", uid: 1001, gid: 1002 },
    });

    expect(trees).toEqual([]);
    expect(applyVolumeRootInitializations({ mounts: [cache], ownedTrees: trees, declaredOwnership })).toEqual(
      [{ ...cache, initialization: { owner: "each-writer" } }],
    );
  });

  test("seeds writable service caches with the realized project user ids", () => {
    const cache = {
      ...volume("/var/cache/packages", "lando-cache-packages"),
      origin: "service",
    } as const satisfies VolumeMountPlan;
    const roCache: VolumeMountPlan = { ...cache, target: target("/var/cache/read-only"), readOnly: true };
    const authoredCache: VolumeMountPlan = {
      ...cache,
      target: target("/var/cache/authored"),
      origin: "authored",
    };
    const serviceData: VolumeMountPlan = { ...volume("/var/lib/data", "service-data"), origin: "service" };
    const mounts = [cache, roCache, authoredCache, serviceData];
    const trees = projectUserVolumeTrees({
      mounts,
      cacheStores: new Set(["lando-cache-packages"]),
      projectUser: { name: "app", uid: 1001, gid: 1002 },
    });

    expect(applyVolumeRootInitializations({ mounts, ownedTrees: trees })).toEqual([
      {
        ...cache,
        initialization: { owner: "user", user: "1001:1002", mode: 0o770 },
      },
      roCache,
      authoredCache,
      serviceData,
    ]);
  });

  test("prepares a fresh derived volume for the project user ids", () => {
    expect(
      projectUserVolumeTrees({
        mounts: [volume("/var/lib/app", "lando-app--data")],
        projectUser,
      }),
    ).toEqual([{ target: "/var/lib/app", owner: "33:33" }]);
  });

  test("leaves the persisted home, authored storage, and binds alone while owning an empty shadow", () => {
    const homeVolume = volume("/home/www-data", "lando-app--home");
    const shadowVolume = volume("/app/vendor", "lando-app--shadow--vendor");
    const authoredVolume = volume("/data", "lando-app--storage--data", "authored");
    const mounts = [
      homeVolume,
      shadowVolume,
      authoredVolume,
      bind("/app", "app"),
      bind("/data/local/source"),
    ];
    const trees = projectUserVolumeTrees({
      mounts,
      projectUser,
      homeStore: "lando-app--home",
    });
    const initialized = applyVolumeRootInitializations({
      mounts,
      ownedTrees: trees,
      homeStore: "lando-app--home",
    });
    expect(initialized.find((mount) => mount.target === "/app/vendor")).toEqual({
      ...shadowVolume,
      initialization: { owner: "user", user: "33:33", mode: 0o770 },
    });
    expect(initialized.find((mount) => mount.target === "/home/www-data")).toEqual(homeVolume);
    expect(initialized.find((mount) => mount.target === "/data")).toEqual(authoredVolume);
  });

  test.each(["/app/./", "/application/project", "/app/../outside/project"])(
    "does not own authored /app when app bind %s is not strictly inside it",
    (appTarget) => {
      expect(
        projectUserVolumeTrees({
          mounts: [volume("/app", "store", "authored"), bind(appTarget, "app")],
          projectUser,
        }),
      ).toEqual([]);
    },
  );

  test("creates only normalized, contained mount parents before chowning a derived tree", () => {
    const shadowVolume = volume("/app/vendor", "shadow");
    const mounts = [
      shadowVolume,
      bind("/app/vendor/./acme/old/../config.ini"),
      bind("/app/vendor/acme/other.ini"),
      bind("/app/vendor/../outside/dir/config.ini"),
      { ...tmpfs(), target: target("/app/vendor/build's cache/tmp") },
      volume("/app/vendor/another/cache", "cache", "authored"),
    ];
    const trees = projectUserVolumeTrees({
      mounts,
      projectUser,
    });
    const initialized = applyVolumeRootInitializations({ mounts, ownedTrees: trees });
    expect(initialized[0]).toEqual({
      ...shadowVolume,
      initialization: {
        owner: "user",
        user: "33:33",
        mode: 0o770,
        mountParents: [
          target("/app/vendor/acme"),
          target("/app/vendor/another"),
          target("/app/vendor/build's cache"),
        ],
      },
    });
  });

  test("emits no ownership intent for enclosing storage without a realized project user", () => {
    const mounts = [volume("/app", "store", "authored"), bind("/app/web/main", "app")];
    const trees = projectUserVolumeTrees({ mounts });
    expect(applyVolumeRootInitializations({ mounts, ownedTrees: trees })).toEqual(mounts);
  });
});

describe("projectUserTmpfsMounts", () => {
  test("adds ids and a writable mode to a tmpfs mount", () => {
    const expected: TmpfsMountPlan = {
      ...tmpfs(),
      options: "size=64m,uid=33,gid=33,mode=0770",
    };
    expect(projectUserTmpfsMounts([tmpfs("size=64m")], projectUser)).toEqual([expected]);
  });

  test("preserves authored uid, gid, and mode options", () => {
    const expected: TmpfsMountPlan = { ...tmpfs(), options: "uid=0,gid=0,mode=1777" };
    expect(projectUserTmpfsMounts([tmpfs("uid=0,gid=0,mode=1777")], projectUser)).toEqual([expected]);
  });

  test("does not touch mounts without a project user", () => {
    const mounts = [tmpfs()];
    expect(projectUserTmpfsMounts(mounts, undefined)).toEqual(mounts);
  });
});
