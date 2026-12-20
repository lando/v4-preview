import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  type ServiceProcessUser,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { CREATE_CONFIG_LABEL } from "../src/create-fingerprint.ts";
import { createUser } from "../src/service-create-lowering.ts";
import {
  commonContainerLabels,
  containerCreateBodyFragment,
  containerHostConfigFragment,
} from "../src/service-create-request.ts";
import { service as creationService, ctx, fakeEngine, withService } from "./fixtures/environment-values.ts";
import { bringUp } from "./support/service-creation.ts";

const baseService: ServicePlan = makeServicePlanFixture({
  type: "php:8.3",
  provider: ProviderId.make("lando"),
  artifact: { kind: "ref", ref: "php:8.3-apache-bookworm" },
  home: { state: "persisted", target: "/var/www", store: "lando-app--home", user: "www-data" },
});

const service = (
  overrides: Partial<Pick<ServicePlan, "projectUser" | "user" | "processUser">> = {},
): ServicePlan => makeServicePlanFixture({ ...baseService, ...overrides });

const plan = (value: ServicePlan): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("project-user"),
    name: "Project User",
    slug: "project-user",
    root: AbsolutePath.make("/tmp/project-user"),
    provider: value.provider,
    services: { [value.name]: value },
    networking: landoNetworkingPlan({
      slug: "project-user",
      serviceNames: [value.name],
      sharedCrossAppNetwork: true,
    }),
    primaryService: undefined,
  });

describe("project-user container creation", () => {
  const projectUser = { name: "www-data", uid: 33, gid: 33 };

  test("Given a realized project user, Then HostConfig maps that id with keep-id", () => {
    const value = service({ projectUser });
    const config = Result.getOrThrow(containerHostConfigFragment(plan(value), value));
    expect(config.UsernsMode).toBe("keep-id:uid=33,gid=33");
  });

  test("Given no project user, Then no user namespace is requested", () => {
    expect(Result.getOrThrow(containerHostConfigFragment(plan(service()), service()))).not.toHaveProperty(
      "UsernsMode",
    );
  });

  test("Given an explicit create user, Then it overrides the planned process user", () => {
    const value = service({
      projectUser,
      user: "root",
      processUser: { source: "user", user: "root" },
    });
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

describe("createUser lowers the resolved process user", () => {
  test.each([
    ["a project-user identity", { source: "project-user", user: "1000:1000" }, "1000:1000"],
    ["a plan user identity", { source: "user", user: "root" }, "root"],
  ] satisfies ReadonlyArray<readonly [string, ServiceProcessUser, string]>)(
    "Given %s, Then creation uses it explicitly",
    (_label, processUser, user) => {
      const value = service({ processUser });
      expect(createUser(value)).toEqual({ source: "plan", user });
    },
  );

  test("Given the image source, Then creation keeps the image-at-start behavior", () => {
    expect(createUser(service({ processUser: { source: "image" } }))).toEqual({
      source: "image",
      readAtStart: false,
    });
    expect(
      createUser(
        service({
          projectUser: { name: "www-data", uid: 33, gid: 33 },
          processUser: { source: "image" },
        }),
      ),
    ).toEqual({ source: "image", readAtStart: true });
  });
});

describe("image-renumber container creation", () => {
  const withMapping = (value: ServicePlan): ServicePlan =>
    makeServicePlanFixture({
      ...value,
      extensions: { ...value.extensions, "@lando/core/project-user-mapping": "image-renumber" },
    });
  const renumbered = withMapping(
    service({
      projectUser: { name: "www-data", uid: 1000, gid: 1000 },
      processUser: { source: "image" },
    }),
  );

  test("Given an image-renumber plan, Then no user namespace is requested", () => {
    expect(Result.getOrThrow(containerHostConfigFragment(plan(renumbered), renumbered))).not.toHaveProperty(
      "UsernsMode",
    );
  });

  test("Given a numeric renumbered identity, Then createUser uses the host id pair", () => {
    const value = withMapping(
      service({
        projectUser: { name: "1000", uid: 1000, gid: 1000 },
        processUser: { source: "project-user", user: "1000:1000" },
      }),
    );
    expect(createUser(value)).toEqual({ source: "plan", user: "1000:1000" });
  });

  test("Given an explicit user on a numeric renumbered plan, Then createUser keeps that user", () => {
    const value = withMapping(
      service({
        projectUser: { name: "1000", uid: 1000, gid: 1000 },
        user: "root",
        processUser: { source: "user", user: "root" },
      }),
    );
    expect(createUser(value)).toEqual({ source: "plan", user: "root" });
  });

  test("Given a numeric renumbered identity, Then the create body names it explicitly", () => {
    const value = withMapping(
      service({
        projectUser: { name: "1000", uid: 1000, gid: 1000 },
        processUser: { source: "project-user", user: "1000:1000" },
      }),
    );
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
  const custom: ServicePlan = makeServicePlanFixture({
    ...creationService,
    user: "2000:2000",
    processUser: { source: "project-user", user: "1000:1000" },
    projectUser: { name: "1000", uid: 1000, gid: 1000 },
    extensions: { ...creationService.extensions, "@lando/core/project-user-mapping": "image-renumber" },
  });

  // When the provider creates the container.
  await Effect.runPromise(bringUp(withService(custom), { api: engine.api, ctx }));

  // Then it runs as the host ids that replaced the configured user.
  const body = engine.calls.find((call) => call.path.startsWith("/containers/create?"))?.body;
  expect(body).toMatchObject({ User: "1000:1000" });
});

test("an explicit job user on an image-renumber parent is created as that user, not the host ids", async () => {
  // Given a clone whose own user override won over the parent's numeric renumber substitution.
  const engine = fakeEngine();
  const clone: ServicePlan = makeServicePlanFixture({
    ...creationService,
    name: ServiceName.make("app-schedule-root"),
    user: "root",
    processUser: { source: "user", user: "root" },
    projectUser: { name: "1000", uid: 1000, gid: 1000 },
    extensions: { ...creationService.extensions, "@lando/core/project-user-mapping": "image-renumber" },
  });

  // When the provider creates the container.
  await Effect.runPromise(bringUp(withService(clone), { api: engine.api, ctx }));

  // Then the requested user stays in the create request.
  const body = engine.calls.find((call) => call.path.startsWith("/containers/create?"))?.body;
  expect(body).toMatchObject({ User: "root" });
});
