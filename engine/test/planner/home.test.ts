import { describe, expect, it } from "bun:test";

import { LandofileValidationError } from "@lando/sdk/errors";
import {
  PortablePath,
  type ServiceConfig,
  type ServicePlan,
  landoServiceHomeStoreName as homeStoreName,
} from "@lando/sdk/schema";
import type { ServiceImageIdentity } from "@lando/sdk/services";

import {
  applyServiceHome,
  hasCustomImage,
  resolveHomePath,
  serviceHomeIntent,
} from "../../src/planner/home.ts";
import { prepareServiceMounts } from "../../src/planner/mounts.ts";

const identity: ServiceImageIdentity = {
  defaultUser: "node",
  homes: { node: "/home/node", root: "/root" },
};

const intentFor = (service: ServiceConfig, declared: ServiceImageIdentity | undefined = identity) =>
  serviceHomeIntent({ service, serviceTypeId: "node:22", identity: declared });

const planWith = (overrides: Partial<ServicePlan> = {}): ServicePlan =>
  ({
    name: "web",
    type: "node:22",
    provider: "test",
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: { resolvedAt: undefined, source: "x", runtime: 4 },
    extensions: {},
    ...overrides,
  }) as unknown as ServicePlan;

describe("hasCustomImage", () => {
  it("Given a service with no image or build, When inspected, Then the image is the service type's own", () => {
    expect(hasCustomImage({} as ServiceConfig)).toBe(false);
  });

  it("Given a service with image:, When inspected, Then the image is custom", () => {
    expect(hasCustomImage({ image: "my/app:1" } as ServiceConfig)).toBe(true);
  });

  it("Given a Compose build block, When inspected, Then the image is custom", () => {
    expect(hasCustomImage({ build: { context: "." } } as unknown as ServiceConfig)).toBe(true);
  });

  it("Given Lando build steps, When inspected, Then the image is still the service type's own", () => {
    expect(hasCustomImage({ build: { artifact: ["echo hi"] } } as unknown as ServiceConfig)).toBe(false);
  });
});

describe("serviceHomeIntent", () => {
  it("Given a custom image, When the intent is built, Then the type's identity is dropped", () => {
    expect(intentFor({ image: "my/app:1" } as ServiceConfig).identity).toBeUndefined();
  });

  it("Given a planner-pinned catalog artifact tag, When the intent is built, Then the type's identity is kept", () => {
    // The planner writes the service type's own published image onto the config
    // as `image` before planning. That is Lando's image, not the author's, so it
    // must not look like a custom image.
    const intent = serviceHomeIntent({
      service: { image: "docker.io/lando/mariadb:10.6" } as ServiceConfig,
      serviceTypeId: "mariadb",
      identity,
      pinnedArtifactTag: "docker.io/lando/mariadb:10.6",
    });
    expect(intent.identity).toEqual(identity);
  });

  it("Given the type's own image, When the intent is built, Then the identity is kept", () => {
    expect(intentFor({} as ServiceConfig).identity).toEqual(identity);
  });
});

describe("resolveHomePath", () => {
  it("Given home: false, When resolved, Then no home is persisted", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({ home: false } as ServiceConfig),
      plannedUser: undefined,
    });
    expect(resolved).toBeUndefined();
  });

  it("Given an explicit path, When resolved, Then it wins without consulting the identity", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({ home: { path: "/srv/home" } } as ServiceConfig, undefined),
      plannedUser: undefined,
    });
    expect(resolved).toBe("/srv/home");
  });

  it("Given no planned user, When resolved, Then the identity's default user selects the home", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({} as ServiceConfig),
      plannedUser: undefined,
    });
    expect(resolved).toBe("/home/node");
  });

  it("Given a planned user with a group, When resolved, Then only the principal selects the home", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({} as ServiceConfig),
      plannedUser: "root:wheel",
    });
    expect(resolved).toBe("/root");
  });

  it("Given a planned user the identity does not declare, When resolved, Then no home is persisted", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({} as ServiceConfig),
      plannedUser: "nobody",
    });
    expect(resolved).toBeUndefined();
  });

  it("Given a planned user named like an inherited object property, When resolved, Then no home is persisted", () => {
    for (const plannedUser of ["constructor", "toString", "__proto__", "hasOwnProperty:www-data"]) {
      const resolved = resolveHomePath({
        serviceName: "web",
        intent: intentFor({} as ServiceConfig),
        plannedUser,
      });
      expect(resolved).toBeUndefined();
    }
  });

  it("Given a custom image and no explicit path, When resolved, Then no home is persisted", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({ image: "my/app:1" } as ServiceConfig),
      plannedUser: undefined,
    });
    expect(resolved).toBeUndefined();
  });

  it("Given a custom image and home: false, When resolved, Then nothing is persisted and nothing fails", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({ image: "my/app:1", home: false } as ServiceConfig),
      plannedUser: undefined,
    });
    expect(resolved).toBeUndefined();
  });

  it("Given a custom image and an explicit path, When resolved, Then the authored path is used", () => {
    const resolved = resolveHomePath({
      serviceName: "web",
      intent: intentFor({ image: "my/app:1", home: { path: "/data/home" } } as ServiceConfig),
      plannedUser: undefined,
    });
    expect(resolved).toBe("/data/home");
  });
});

describe("applyServiceHome", () => {
  it("Given an enabled home, When applied, Then exactly one service-scoped store is added", () => {
    const result = applyServiceHome({
      servicePlan: planWith(),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({} as ServiceConfig),
    }) as ServicePlan;
    expect(result.mounts).toEqual([
      {
        type: "volume",
        origin: "derived",
        store: homeStoreName("myapp", "web", "node"),
        target: PortablePath.make("/home/node"),
        readOnly: false,
      },
    ]);
  });

  it("Given authored storage already at the home path, When applied, Then the authored mount is kept verbatim", () => {
    const authored = {
      type: "volume" as const,
      store: "myapp-web-cache",
      target: PortablePath.make("/home/node"),
      readOnly: true,
    };
    const result = applyServiceHome({
      servicePlan: planWith({ mounts: [authored] }),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({} as ServiceConfig),
    }) as ServicePlan;
    expect(result.mounts).toEqual([authored]);
  });

  const applyAuthoredThenHome = (target: string): ServicePlan => {
    const withStorage = prepareServiceMounts({
      servicePlan: planWith(),
      normalizedConfig: {},
      storage: [{ store: "myapp-web-cache", target, readOnly: false }],
      context: { appRoot: "/tmp/app", appSlug: "myapp", serviceName: "web" },
    });
    expect(withStorage).not.toBeInstanceOf(LandofileValidationError);
    if (withStorage instanceof Error) throw withStorage;
    return applyServiceHome({
      servicePlan: withStorage.servicePlan,
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({} as ServiceConfig),
    }) as ServicePlan;
  };

  it("Given authored storage with a trailing slash, When applied, Then it is still the same destination", () => {
    expect(applyAuthoredThenHome("/home/node/").mounts).toEqual([
      {
        type: "volume",
        store: "myapp-web-cache",
        target: PortablePath.make("/home/node"),
        readOnly: false,
        origin: "authored",
      },
    ]);
  });

  it("Given authored storage spelled with dot segments, When applied, Then it is the same destination as the home", () => {
    expect(applyAuthoredThenHome("/home/./other/../node").mounts).toEqual([
      {
        type: "volume",
        store: "myapp-web-cache",
        target: PortablePath.make("/home/node"),
        readOnly: false,
        origin: "authored",
      },
    ]);
  });

  it("Given authored storage with repeated separators, When applied, Then it is the same destination as the home", () => {
    expect(applyAuthoredThenHome("/home//node").mounts).toEqual([
      {
        type: "volume",
        store: "myapp-web-cache",
        target: PortablePath.make("/home/node"),
        readOnly: false,
        origin: "authored",
      },
    ]);
  });

  it("Given a home authored with a trailing slash, When applied, Then the written target is canonical", () => {
    const result = applyServiceHome({
      servicePlan: planWith(),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({ home: { path: "/home/node/" } } as ServiceConfig),
    }) as ServicePlan;
    expect(result.mounts[0]?.target).toBe(PortablePath.make("/home/node"));
  });

  it("Given the planned user on the plan, When applied, Then that user's home is selected", () => {
    const result = applyServiceHome({
      servicePlan: planWith({ user: "root" }),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({} as ServiceConfig),
    }) as ServicePlan;
    expect(result.mounts[0]?.target).toBe(PortablePath.make("/root"));
  });

  it("Given home: false, When applied, Then storage is untouched", () => {
    const result = applyServiceHome({
      servicePlan: planWith(),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({ home: false } as ServiceConfig),
    }) as ServicePlan;
    expect(result.mounts).toEqual([]);
  });

  it("Given an explicit home path that is the filesystem root, When applied, Then it is refused", () => {
    const result = applyServiceHome({
      servicePlan: planWith(),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({ home: { path: "/" } } as ServiceConfig),
    });
    expect(result).toBeInstanceOf(LandofileValidationError);
    expect(result).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [{ path: ["services", "web", "home", "path"] }],
    });
    expect(String((result as LandofileValidationError).message)).toContain(
      "cannot mount over the filesystem root",
    );
  });

  it("Given an explicit home path that resolves to root, When applied, Then it is refused", () => {
    const result = applyServiceHome({
      servicePlan: planWith(),
      serviceName: "web",
      appSlug: "myapp",
      appRoot: "/tmp/app",
      intent: intentFor({ home: { path: "/data/.." } } as ServiceConfig),
    });
    expect(result).toBeInstanceOf(LandofileValidationError);
    expect(result).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [{ path: ["services", "web", "home", "path"] }],
    });
  });
});
