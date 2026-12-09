import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { DateTime, Effect, Result } from "effect";

import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { projectUserNumericCreateUser } from "../src/service-create-lowering.ts";
import {
  commonContainerLabels,
  containerCreateBodyFragment,
  containerHostConfigFragment,
} from "../src/service-create-request.ts";
import { service as creationService, ctx, fakeEngine, withService } from "./fixtures/environment-values.ts";
import { bringUp } from "./support/service-creation.ts";

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-15T00:00:00Z"),
  source: "project-user",
  runtime: 4 as const,
};

const baseService: ServicePlan = {
  name: ServiceName.make("web"),
  type: "php:8.3",
  provider: ProviderId.make("lando"),
  artifact: { kind: "ref", ref: "php:8.3-apache-bookworm" },
  environment: {},
  home: { state: "persisted", target: "/var/www", store: "lando-app--home", user: "www-data" },
  mounts: [],
  endpoints: [],
  hostAliases: [],
  routes: [],
  dependsOn: [],
  metadata,
  extensions: {},
};

const service = (overrides: Partial<Pick<ServicePlan, "projectUser" | "user">> = {}): ServicePlan => ({
  ...baseService,
  ...overrides,
});

const plan = (value: ServicePlan): AppPlan => ({
  valueModel: 1,
  id: AppId.make("project-user"),
  name: "Project User",
  slug: "project-user",
  root: AbsolutePath.make("/tmp/project-user"),
  provider: value.provider,
  services: { [value.name]: value },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  networking: landoNetworkingPlan({
    slug: "project-user",
    serviceNames: [value.name],
    sharedCrossAppNetwork: true,
  }),
  extensions: {},
});

describe("project-user container creation", () => {
  const projectUser = { name: "www-data", uid: 33, gid: 33 };

  test("Given a realized project user, Then HostConfig maps that id with keep-id", () => {
    const config = Result.getOrThrow(
      containerHostConfigFragment(plan(service({ projectUser })), service({ projectUser })),
    );
    expect(config.UsernsMode).toBe("keep-id:uid=33,gid=33");
  });

  test("Given no project user, Then no user namespace is requested", () => {
    expect(Result.getOrThrow(containerHostConfigFragment(plan(service()), service()))).not.toHaveProperty(
      "UsernsMode",
    );
  });

  test("Given an explicit create user, Then it overrides the authored process user", () => {
    const value = service({ projectUser, user: "root" });
    const body = Result.getOrThrow(containerCreateBodyFragment(plan(value), value, { createUser: "node" }));
    expect(body.User).toBe("node");
  });

  test("Given a project user and an inspected image user, Then the image user is preserved", () => {
    const value = service({ projectUser });
    const body = Result.getOrThrow(containerCreateBodyFragment(plan(value), value, { createUser: "node" }));
    expect(body.User).toBe("node");
  });

  test("Given no process user, Then the create body omits User", () => {
    const body = Result.getOrThrow(containerCreateBodyFragment(plan(service()), service()));
    expect(body).not.toHaveProperty("User");
  });

  test("The mapping is part of the create fingerprint", () => {
    const without = Result.getOrThrow(commonContainerLabels(plan(service()), service()))[CREATE_CONFIG_LABEL];
    const withMapping = Result.getOrThrow(
      commonContainerLabels(plan(service({ projectUser })), service({ projectUser })),
    )[CREATE_CONFIG_LABEL];
    const changedIds = Result.getOrThrow(
      commonContainerLabels(
        plan(service({ projectUser: { name: "www-data", uid: 34, gid: 34 } })),
        service({ projectUser: { name: "www-data", uid: 34, gid: 34 } }),
      ),
    )[CREATE_CONFIG_LABEL];
    expect(withMapping).not.toBe(without);
    expect(changedIds).not.toBe(withMapping);
  });
});

describe("image-renumber container creation", () => {
  const withMapping = (value: ServicePlan): ServicePlan => ({
    ...value,
    extensions: { ...value.extensions, "@lando/core/project-user-mapping": "image-renumber" },
  });
  const renumbered = withMapping(service({ projectUser: { name: "www-data", uid: 1000, gid: 1000 } }));

  test("Given an image-renumber plan, Then no user namespace is requested", () => {
    expect(Result.getOrThrow(containerHostConfigFragment(plan(renumbered), renumbered))).not.toHaveProperty(
      "UsernsMode",
    );
  });

  test("Given a numeric renumbered identity, Then the create user is the host id pair", () => {
    expect(
      projectUserNumericCreateUser(
        withMapping(service({ projectUser: { name: "1000", uid: 1000, gid: 1000 } })),
      ),
    ).toBe("1000:1000");
    expect(projectUserNumericCreateUser(renumbered)).toBeUndefined();
    expect(
      projectUserNumericCreateUser(service({ projectUser: { name: "www-data", uid: 33, gid: 33 } })),
    ).toBeUndefined();
  });

  test("Given a numeric renumbered identity, Then the create body names it explicitly", () => {
    const value = withMapping(service({ projectUser: { name: "1000", uid: 1000, gid: 1000 } }));
    const body = Result.getOrThrow(
      containerCreateBodyFragment(plan(value), value, { createUser: "1000:1000" }),
    );
    expect(body.User).toBe("1000:1000");
  });

  test("The realization is part of the create fingerprint", () => {
    const keepId = { name: "www-data", uid: 1000, gid: 1000 };
    const namespaced = Result.getOrThrow(
      commonContainerLabels(plan(service({ projectUser: keepId })), service({ projectUser: keepId })),
    )[CREATE_CONFIG_LABEL];
    const renamed = Result.getOrThrow(commonContainerLabels(plan(renumbered), renumbered))[
      CREATE_CONFIG_LABEL
    ];
    expect(renamed).not.toBe(namespaced);
  });
});

test("an image-renumber custom image is created as the realized host ids, not its authored user", async () => {
  // Given a custom image whose numeric process user the rootful engine realized as the host ids.
  const engine = fakeEngine();
  const custom: ServicePlan = {
    ...creationService,
    user: "2000:2000",
    projectUser: { name: "1000", uid: 1000, gid: 1000 },
    extensions: { ...creationService.extensions, "@lando/core/project-user-mapping": "image-renumber" },
  };

  // When the provider creates the container.
  await Effect.runPromise(bringUp(withService(custom), { api: engine.api, ctx }));

  // Then it runs as the host ids that replaced the configured user.
  const body = engine.calls.find((call) => call.path.startsWith("/containers/create?"))?.body;
  expect(body).toMatchObject({ User: "1000:1000" });
});
