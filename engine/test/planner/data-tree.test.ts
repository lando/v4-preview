import { describe, expect, test } from "bun:test";

import { DataTreeOwnershipCapabilityError } from "@lando/sdk/errors";
import { PortablePath, type VolumeMountPlan } from "@lando/sdk/schema";

import {
  SHADOW_ROOT_MODE,
  TREE_ROOT_MODES,
  applyVolumeRootInitializations,
  projectUserVolumeTrees,
  resolveDataTreeOwnership,
} from "../../src/planner/data-tree.ts";

const solrIdentity = { defaultUser: "solr", homes: { solr: "/var/solr", root: "/root" } } as const;

const intent = (overrides: Record<string, unknown> = {}) => ({
  serviceName: "search",
  serviceType: "solr",
  identity: solrIdentity,
  hasCustomImage: false,
  trees: [{ target: "/var/solr", owner: "planned-user" as const, seededOwners: ["solr", "8983"] }],
  ...overrides,
});

describe("resolveDataTreeOwnership", () => {
  test.each(["first", "last"])("each-writer declared %s supersedes an unknown principal", (position) => {
    const shared = { target: "/var/solr", owner: "each-writer" } as const;
    const planned = intent().trees;
    const trees = position === "first" ? [shared, ...planned] : [...planned, shared];
    expect(resolveDataTreeOwnership({ ...intent(), trees, plannedUser: "unknown" })).toEqual([]);
  });

  test.each(["constructor", "toString", "__proto__", "hasOwnProperty:staff"])(
    "refuses inherited object principal %s",
    (plannedUser) => {
      const resolved = resolveDataTreeOwnership({ ...intent(), plannedUser });
      expect(resolved).toBeInstanceOf(DataTreeOwnershipCapabilityError);
    },
  );
  test("Given no planned user, When resolved, Then the image's own identity owns the tree and nothing is prepared", () => {
    expect(resolveDataTreeOwnership({ ...intent(), plannedUser: undefined })).toEqual([]);
  });

  test("Given root, When resolved, Then no preparation is needed", () => {
    expect(resolveDataTreeOwnership({ ...intent(), plannedUser: "root" })).toEqual([]);
    expect(resolveDataTreeOwnership({ ...intent(), plannedUser: "0:0" })).toEqual([]);
  });

  test("Given a principal the image already seeds, When resolved, Then no preparation is needed", () => {
    expect(resolveDataTreeOwnership({ ...intent(), plannedUser: "solr" })).toEqual([]);
    expect(resolveDataTreeOwnership({ ...intent(), plannedUser: "8983:8983" })).toEqual([]);
  });

  test("Given a numeric uid and gid, When resolved, Then the tree keeps both ids", () => {
    const resolved = resolveDataTreeOwnership({ ...intent(), plannedUser: "10001:10002" });
    expect(resolved).toEqual([{ target: "/var/solr", owner: "10001:10002" }]);
  });

  test("Given a user the service type declares, When resolved, Then the tree is prepared for it", () => {
    const resolved = resolveDataTreeOwnership({
      ...intent({
        trees: [{ target: "/data", owner: "planned-user" as const, seededOwners: ["root", "0"] }],
      }),
      plannedUser: "solr",
    });
    expect(resolved).toEqual([{ target: "/data", owner: "solr" }]);
  });

  test("Given a user the service type does not declare, When resolved, Then it refuses and names the user option", () => {
    const resolved = resolveDataTreeOwnership({ ...intent(), plannedUser: "www-data" });
    expect(resolved).toBeInstanceOf(DataTreeOwnershipCapabilityError);
    const error = resolved as DataTreeOwnershipCapabilityError;
    expect(error.service).toBe("search");
    expect(error.serviceType).toBe("solr");
    expect(error.target).toBe("/var/solr");
    expect(error.path).toEqual(["services", "search", "user"]);
    expect(error.user).toBe("www-data");
    expect(error.message).toContain("/var/solr");
    expect(error.remediation).toContain("numeric");
  });

  test("Given a custom image and a named user, When resolved, Then it refuses and names the image option", () => {
    const resolved = resolveDataTreeOwnership({
      ...intent({ hasCustomImage: true, identity: undefined }),
      plannedUser: "solr",
    });
    expect(resolved).toBeInstanceOf(DataTreeOwnershipCapabilityError);
    expect((resolved as DataTreeOwnershipCapabilityError).path).toEqual(["services", "search", "image"]);
  });

  test("Given a custom image and a numeric uid, When resolved, Then the tree is still preparable", () => {
    const resolved = resolveDataTreeOwnership({
      ...intent({ hasCustomImage: true, identity: undefined }),
      plannedUser: "10001",
    });
    expect(resolved).toEqual([{ target: "/var/solr", owner: "10001" }]);
  });

  test("Given a service type with no declared identity, When resolved, Then it refuses and names the type option", () => {
    const resolved = resolveDataTreeOwnership({
      ...intent({ identity: undefined }),
      plannedUser: "www-data",
    });
    expect(resolved).toBeInstanceOf(DataTreeOwnershipCapabilityError);
    expect((resolved as DataTreeOwnershipCapabilityError).path).toEqual(["services", "search", "type"]);
  });
});

describe("applyVolumeRootInitializations", () => {
  test("keeps each-writer roots open even beneath a planned-user parent volume", () => {
    const dataMount: VolumeMountPlan = {
      type: "volume",
      store: "data",
      target: PortablePath.make("/data"),
      readOnly: false,
      origin: "service",
    };
    const cacheMount: VolumeMountPlan = {
      type: "volume",
      store: "cache",
      target: PortablePath.make("/data/cache"),
      readOnly: false,
      origin: "service",
    };
    const initialized = applyVolumeRootInitializations({
      mounts: [dataMount, cacheMount],
      ownedTrees: [{ target: "/data", owner: "1000" }],
      declaredOwnership: [{ target: "/data/cache", owner: "each-writer" }],
    });
    expect(initialized).toEqual([
      {
        ...dataMount,
        initialization: { owner: "user", user: "1000", mode: TREE_ROOT_MODES.data },
      },
      {
        ...cacheMount,
        initialization: { owner: "each-writer" },
      },
    ]);
  });

  test("does not override an each-writer root with a planned-user claim", () => {
    const dataMount: VolumeMountPlan = {
      type: "volume",
      store: "data",
      target: PortablePath.make("/data"),
      readOnly: false,
      origin: "service",
    };
    const dbMount: VolumeMountPlan = {
      type: "volume",
      store: "db",
      target: PortablePath.make("/database"),
      readOnly: false,
      origin: "service",
    };
    const initialized = applyVolumeRootInitializations({
      mounts: [dataMount, dbMount],
      ownedTrees: [
        { target: "/data", owner: "1000" },
        { target: "/database", owner: "1001" },
      ],
      declaredOwnership: [{ target: "/data", owner: "each-writer" }],
    });
    expect(initialized).toEqual([
      { ...dataMount, initialization: { owner: "each-writer" } },
      {
        ...dbMount,
        initialization: { owner: "user", user: "1001", mode: TREE_ROOT_MODES.data },
      },
    ]);
  });

  test("marks derived exclude shadows for effective-user initialization while leaving persisted homes and binds alone", () => {
    const shadowMount: VolumeMountPlan = {
      type: "volume",
      store: "shadow",
      target: PortablePath.make("/app/node_modules"),
      readOnly: false,
      origin: "derived",
    };
    const homeMount: VolumeMountPlan = {
      type: "volume",
      store: "home",
      target: PortablePath.make("/home/node"),
      readOnly: false,
      origin: "derived",
    };
    const subBind = {
      type: "bind" as const,
      source: "/host/sub",
      target: PortablePath.make("/app/node_modules/pkg/sub"),
      readOnly: false,
      realization: "passthrough" as const,
      origin: "derived" as const,
    };
    const initialized = applyVolumeRootInitializations({
      mounts: [shadowMount, homeMount, subBind],
      ownedTrees: [],
      homeStore: "home",
      homeTarget: "/home/node",
    });
    expect(initialized).toEqual([
      {
        ...shadowMount,
        initialization: {
          owner: "user",
          mode: SHADOW_ROOT_MODE,
          mountParents: [PortablePath.make("/app/node_modules/pkg")],
        },
      },
      homeMount,
      subBind,
    ]);
  });

  test("uses home mode 0755 for prepared persisted homes and ignores read-only or subpath mounts", () => {
    const homeMount: VolumeMountPlan = {
      type: "volume",
      store: "home",
      target: PortablePath.make("/home/solr"),
      readOnly: false,
      origin: "derived",
    };
    const roMount: VolumeMountPlan = {
      type: "volume",
      store: "ro",
      target: PortablePath.make("/ro"),
      readOnly: true,
      origin: "derived",
    };
    const subMount: VolumeMountPlan = {
      type: "volume",
      store: "sub",
      target: PortablePath.make("/sub"),
      readOnly: false,
      subpath: "nested",
      origin: "derived",
    };
    const initialized = applyVolumeRootInitializations({
      mounts: [homeMount, roMount, subMount],
      ownedTrees: [{ target: "/home/solr", owner: "solr" }],
      homeStore: "home",
      homeTarget: "/home/solr",
    });
    expect(initialized).toEqual([
      {
        ...homeMount,
        initialization: { owner: "user", user: "solr", mode: TREE_ROOT_MODES.home },
      },
      roMount,
      subMount,
    ]);
  });
});

test("prepares writable authored stores inside the app bind, but not read-only stores or siblings", () => {
  const store = (target: string, readOnly = false): VolumeMountPlan => ({
    type: "volume",
    target: PortablePath.make(target),
    store: target,
    origin: "authored",
    readOnly,
  });
  const trees = projectUserVolumeTrees({
    projectUser: { name: "1000", uid: 1000, gid: 1001 },
    mounts: [
      {
        type: "bind",
        target: PortablePath.make("/app"),
        source: "/project",
        role: "app",
        realization: "passthrough",
        readOnly: false,
      },
      store("/app/dependencies"),
      store("/app/reference", true),
      store("/app-data"),
    ],
  });
  expect(trees).toEqual([{ target: "/app/dependencies", owner: "1000:1001" }]);
});
