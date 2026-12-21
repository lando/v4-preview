import { describe, expect, test } from "bun:test";
import { type ProviderCapabilities, ServiceName } from "@lando/sdk/schema";
import type { ServiceTypeHostFacts } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { resolveServiceProcessUser } from "../../src/planner/process-user.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { fileSyncEngineLayer } from "../file-sync-engine.ts";
import { planApp } from "../plan-app.ts";

const host: ServiceTypeHostFacts = {
  os: "linux",
  user: "tester",
  uid: "1000",
  gid: "1000",
  home: "/home/tester",
  arch: "x64",
};

const imageRenumber = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
  projectUserMapping: "image-renumber" as const,
  bindOwnership: "host-ids" as const,
};

const plan = (services: Record<string, unknown>, capabilities: ProviderCapabilities = imageRenumber) =>
  compileTestLandofile({ name: "process-user", services }, "/srv/process-user").pipe(
    Effect.flatMap((landofile) =>
      planApp(
        { purpose: "create", landofile, providerCapabilities: capabilities, host },
        Layer.merge(Registry.layer, fileSyncEngineLayer({ ...TestFileSyncEngine, id: "mutagen" })),
      ),
    ),
  );

describe("resolveServiceProcessUser precedence", () => {
  const projectUser = { name: "1000", uid: 1000, gid: 1000 };
  const numericCreateSubstitution = { uid: 120, gid: 121 };

  test("Given a clone-local user, Then it wins even when it matches the remapped numeric pair", () => {
    expect(
      resolveServiceProcessUser({
        cloneLocalUser: "120:121",
        composedUser: "120:121",
        numericCreateSubstitution,
        projectUser,
      }),
    ).toEqual({ source: "user", user: "120:121" });
  });

  test.each(["120:121", "0120:0121"])(
    "Given composed user %s equal to the substituted numeric ids, Then the project user ids win",
    (composedUser) => {
      expect(
        resolveServiceProcessUser({
          composedUser,
          numericCreateSubstitution,
          projectUser,
        }),
      ).toEqual({ source: "project-user", user: "1000:1000" });
    },
  );

  test("Given another composed user, Then it wins over the project user", () => {
    expect(
      resolveServiceProcessUser({
        composedUser: "root",
        numericCreateSubstitution,
        projectUser,
      }),
    ).toEqual({ source: "user", user: "root" });
  });

  test("Given no composed or clone-local user, Then the image default applies", () => {
    expect(
      resolveServiceProcessUser({
        numericCreateSubstitution,
        projectUser,
      }),
    ).toEqual({ source: "image" });
  });
});

describe("planned process user", () => {
  test("keeps image defaults and explicit service and job users when mapping is unsupported", async () => {
    const app = await Effect.runPromise(
      plan(
        {
          stock: { type: "php:8.3" },
          appserver: {
            type: "php:8.3",
            user: "www-data",
            schedule: [{ name: "as-root", every: "@hourly", run: "true", user: "root" }],
          },
        },
        TestRuntimeProvider.capabilities,
      ),
    );

    const stock = app.services[ServiceName.make("stock")];
    expect(stock?.processUser).toEqual({ source: "image" });
    expect(stock?.projectUser).toBeUndefined();
    expect(stock?.projectUserExplanation?.state).toBe("provider-unsupported");
    expect(app.services[ServiceName.make("appserver")]?.processUser).toEqual({
      source: "user",
      user: "www-data",
    });
    expect(app.services[ServiceName.make("appserver-schedule-root")]?.processUser).toEqual({
      source: "user",
      user: "root",
    });
  });

  test("an image-renumber parent and its inherited jobs use host ids while explicit users win", async () => {
    const app = await Effect.runPromise(
      plan({
        appserver: {
          image: "example.test/custom:1",
          user: "120:121",
          projectUser: "120:121",
          command: ["sleep", "10"],
          schedule: [
            { name: "inherit", every: "@hourly", run: "true" },
            { name: "as-root", every: "@hourly", run: "true", user: "root" },
            { name: "as-numeric", every: "@hourly", run: "true", user: "120:121" },
          ],
        },
        worker: { from: "appserver", command: ["sleep", "10"] },
      }),
    );
    const parent = app.services[ServiceName.make("appserver")];
    expect(parent?.projectUser).toEqual({ name: "1000", uid: 1000, gid: 1000 });
    expect(parent?.user).toBe("120:121");
    expect(parent?.processUser).toEqual({ source: "project-user", user: "1000:1000" });

    const inherit = app.services[ServiceName.make("appserver-schedule")];
    expect(inherit?.projectUser).toEqual(parent?.projectUser);
    expect(inherit?.processUser).toEqual({ source: "project-user", user: "1000:1000" });

    const rootJob = app.services[ServiceName.make("appserver-schedule-root")];
    expect(rootJob?.user).toBe("root");
    expect(rootJob?.projectUser).toEqual(parent?.projectUser);
    expect(rootJob?.processUser).toEqual({ source: "user", user: "root" });

    const numericJob = Object.values(app.services).find(
      (service) =>
        service.name !== inherit?.name &&
        service.name !== rootJob?.name &&
        String(service.name).startsWith("appserver-schedule-") &&
        service.user === "120:121",
    );
    expect(numericJob?.user).toBe("120:121");
    expect(numericJob?.processUser).toEqual({ source: "user", user: "120:121" });

    const worker = app.services[ServiceName.make("worker")];
    expect(worker?.user).toBe("120:121");
    expect(worker?.processUser).toEqual({ source: "project-user", user: "1000:1000" });
  });

  test("build.prepare jobs preserve the prepare-step selector", async () => {
    const app = await Effect.runPromise(
      plan({
        defaultuser: {
          image: "example.test/custom:1",
          user: "120:121",
          projectUser: "120:121",
          command: ["sleep", "10"],
          build: { prepare: ["echo default"] },
        },
        rootstep: {
          image: "example.test/custom:1",
          user: "120:121",
          projectUser: "120:121",
          command: ["sleep", "10"],
          build: { prepare: [{ run: "echo root", user: "root" }] },
        },
      }),
    );
    const defaultJob = app.services[ServiceName.make("defaultuser-prepare")];
    expect(defaultJob?.user).toBe("1000:1000");
    expect(defaultJob?.processUser).toEqual({ source: "project-user", user: "1000:1000" });
    const rootJob = app.services[ServiceName.make("rootstep-prepare")];
    expect(rootJob?.user).toBe("root");
    expect(rootJob?.processUser).toEqual({ source: "user", user: "root" });
  });
});
