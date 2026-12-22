import { describe, expect, test } from "bun:test";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { definePlugin } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  type AppPlanBase,
  PluginManifest,
  PortablePath,
  type ProviderCapabilities,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType, ServiceTypeHostFacts } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { resolveServiceProcessUser } from "../../src/planner/process-user.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { selectCommandIdentity } from "../../src/services/execution-identity.ts";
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

const createConfigOf = (app: AppPlanBase, service: ServicePlan | undefined) => {
  if (service === undefined) throw new Error("Missing planned service");
  const described = describeServiceCreate(app, service, libpodLifecycleDialect);
  if (described.status !== "described")
    throw new Error(`Cannot describe ${service.name}: ${described.reason}`);
  return described;
};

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

  test.each([
    ["an authored command, derived worker, or clone", true],
    ["an image launcher or entrypoint-only override", false],
  ] as const)(
    "Given an authored process %s, Then the realized project user applies only when authored",
    (_label, authoredProcess) => {
      const mapped = { name: "www-data", uid: 33, gid: 33 };
      expect(resolveServiceProcessUser({ projectUser: mapped, authoredProcess })).toEqual(
        authoredProcess ? { source: "project-user", user: "www-data" } : { source: "image" },
      );
    },
  );

  test("Given an authored process without a realized project user, Then the image default applies", () => {
    expect(resolveServiceProcessUser({ authoredProcess: true })).toEqual({ source: "image" });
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

const keepId = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
  projectUserMapping: "userns-keep-id" as const,
};

test("an authored PHP command runs as the realized project user while the stock launcher keeps its identity", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        app: { type: "php:8.3", via: "cli", command: ["sleep", "10"] },
        stock: { type: "php:8.3" },
      },
      keepId,
    ),
  );
  const authored = app.services[ServiceName.make("app")];
  expect(authored?.processUser).toEqual({ source: "project-user", user: "www-data" });
  expect(createConfigOf(app, authored)).toMatchObject({ userSource: "plan", user: "www-data" });
  expect(authored?.home).toMatchObject({ state: "persisted", target: "/var/www" });
  const stock = app.services[ServiceName.make("stock")];
  expect(stock?.processUser).toEqual({ source: "image" });
  expect(createConfigOf(app, stock)).toMatchObject({ userSource: "image" });
});

test("the sshd entrypoint shape keeps the image process user and the www-data project user and home", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        sshd: {
          type: "php:8.4",
          via: "cli",
          entrypoint: ["sh", "-c", "mkdir -p /run/sshd && exec /usr/sbin/sshd -D -e"],
        },
      },
      keepId,
    ),
  );
  const sshd = app.services[ServiceName.make("sshd")];
  expect(sshd?.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
  expect(sshd?.processUser).toEqual({ source: "image" });
  expect(sshd?.home).toMatchObject({ state: "persisted", target: "/var/www" });
  expect(createConfigOf(app, sshd)).toMatchObject({ userSource: "image" });
  expect(selectCommandIdentity({ service: sshd })).toMatchObject({ user: "www-data" });
});

test("an authored entrypoint alone keeps the image process identity", async () => {
  const app = await Effect.runPromise(
    plan({ app: { type: "php:8.3", entrypoint: ["custom-entrypoint"] } }, keepId),
  );
  expect(app.services[ServiceName.make("app")]?.processUser).toEqual({ source: "image" });
  expect(createConfigOf(app, app.services[ServiceName.make("app")])).toMatchObject({
    userSource: "image",
  });
});

test.each(["root", "nobody", "www-data"])(
  "an authored process user (%s) wins over the project-user default",
  async (user) => {
    const app = await Effect.runPromise(
      plan(
        { app: { type: "php:8.3", via: "cli", user, projectUser: "www-data", command: ["sleep", "10"] } },
        keepId,
      ),
    );
    expect(app.services[ServiceName.make("app")]?.processUser).toEqual({ source: "user", user });
    expect(createConfigOf(app, app.services[ServiceName.make("app")])).toMatchObject({
      userSource: "plan",
      user,
    });
  },
);

test("a process user planned by a service type feature wins", async () => {
  const planUserFeature: ServiceFeatureDefinition = {
    id: "test.plan-user",
    priority: 700,
    apply: (ctx) =>
      Effect.sync(() => {
        ctx.setArtifact({ kind: "ref", ref: "alpine:3.22" });
        ctx.setAppMount({
          source: AbsolutePath.make("/srv/process-user"),
          target: PortablePath.make("/app"),
          readOnly: false,
          excludes: [],
          includes: [],
        });
        ctx.setUser("appuser");
      }),
  };
  const type: ServiceType = {
    id: "planned-user",
    name: "planned-user",
    base: "lando",
    schema: Schema.Unknown,
    versions: ["1"],
    artifacts: { "1": "alpine:3.22" },
    identity: {
      defaultUser: "root",
      homes: { root: "/root", "www-data": "/var/www" },
      projectUser: { name: "www-data", uid: 33, gid: 33 },
    },
    resolve: ({ service }) =>
      Effect.succeed({
        base: "lando",
        normalizedConfig: service,
        features: [{ id: planUserFeature.id }],
      }),
  };
  const plugin = definePlugin({
    name: "@test/planned-user",
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: "@test/planned-user",
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      contributes: { serviceTypes: [type.id], serviceFeatures: [planUserFeature.id] },
    }),
    serviceTypes: new Map([[type.id, type]]),
    serviceFeatures: new Map([[planUserFeature.id, planUserFeature]]),
  });
  const app = await Effect.runPromise(
    compileTestLandofile(
      { name: "process-user", services: { app: { type: type.id, command: ["sleep", "10"] } } },
      "/srv/process-user",
    ).pipe(
      Effect.flatMap((landofile) =>
        planApp(
          { purpose: "create", landofile, providerCapabilities: keepId, host },
          Layer.merge(
            Registry.layerWith({ app: false, user: false }, [...bundledPluginModules(), plugin]),
            fileSyncEngineLayer({ ...TestFileSyncEngine, id: "mutagen" }),
          ),
        ),
      ),
    ),
  );
  const service = app.services[ServiceName.make("app")];
  expect(service?.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
  expect(service?.processUser).toEqual({ source: "user", user: "appuser" });
  expect(createConfigOf(app, service)).toMatchObject({ userSource: "plan", user: "appuser" });
});

test.each(["nginx", "static"])(
  "a launcher-scoped %s type drops its implicit project user for an authored command",
  async (type) => {
    const app = await Effect.runPromise(plan({ app: { type, command: ["sh", "-c", "serve"] } }, keepId));
    const service = app.services[ServiceName.make("app")];
    expect(service?.projectUserExplanation?.state).toBe("unresolved");
    expect(service?.processUser).toEqual({ source: "image" });
    expect(createConfigOf(app, service)).toMatchObject({ userSource: "image" });
  },
);

test("an explicit project user on a launcher type still governs an authored command", async () => {
  const app = await Effect.runPromise(
    plan({ app: { type: "nginx", projectUser: "nginx", command: ["sh", "-c", "serve"] } }, keepId),
  );
  expect(app.services[ServiceName.make("app")]?.processUser).toEqual({
    source: "project-user",
    user: "nginx",
  });
  expect(createConfigOf(app, app.services[ServiceName.make("app")])).toMatchObject({
    userSource: "plan",
    user: "nginx",
  });
});

test.each(["unsupported", "opted-out"] as const)(
  "an authored command keeps the image identity when project-user mapping is %s",
  async (state) => {
    const projectUser = state === "opted-out" ? { projectUser: false } : {};
    const capabilities =
      state === "unsupported"
        ? { ...keepId, projectUserMapping: "unsupported" as const, bindOwnership: "unknown" as const }
        : keepId;
    const app = await Effect.runPromise(
      plan({ app: { type: "php:8.3", via: "cli", command: ["sleep", "10"], ...projectUser } }, capabilities),
    );
    const service = app.services[ServiceName.make("app")];
    expect(service?.projectUser).toBeUndefined();
    expect(service?.processUser).toEqual({ source: "image" });
    expect(createConfigOf(app, service)).toMatchObject({ userSource: "image" });
  },
);

test.each([
  ["stock launcher", {}, { userSource: "image" }],
  ["authored command", { command: ["sleep", "10"] }, { userSource: "plan", user: "adminer" }],
] as const)("Adminer selects the process user for its %s", async (_label, process, expected) => {
  const app = await Effect.runPromise(
    plan(
      {
        appserver: { type: "php:8.3", sqlite: { path: "data/site.sqlite" } },
        adminer: { type: "adminer", ...process },
      },
      keepId,
    ),
  );
  const service = app.services[ServiceName.make("adminer")];
  expect(service?.projectUser).toEqual({ name: "adminer", uid: 100, gid: 101 });
  expect(createConfigOf(app, service)).toMatchObject(expected);
});

test("schedule sidecars default to the project user and honor each job's explicit user and sidecar name", async () => {
  const app = await Effect.runPromise(
    plan(
      {
        appserver: {
          type: "php:8.3",
          via: "cli",
          schedule: [
            { name: "inherit", every: "@hourly", run: "true" },
            { name: "as-root", every: "@hourly", run: "true", user: "root" },
            { name: "as-www-data", every: "@hourly", run: "true", user: "www-data" },
          ],
        },
      },
      keepId,
    ),
  );
  for (const [name, processUser, user] of [
    ["appserver-schedule", { source: "project-user", user: "www-data" }, "www-data"],
    ["appserver-schedule-root", { source: "user", user: "root" }, "root"],
    ["appserver-schedule-www-data", { source: "user", user: "www-data" }, "www-data"],
  ] as const) {
    const service = app.services[ServiceName.make(name)];
    expect(service?.processUser).toEqual(processUser);
    expect(createConfigOf(app, service)).toMatchObject({ userSource: "plan", user });
  }
});

test("image renumbering keeps the catalog account name and custom numeric user host ids", async () => {
  const app = await Effect.runPromise(
    plan({
      app: { type: "php:8.3", via: "cli", command: ["sleep", "10"] },
      custom: {
        image: "example.test/custom:1",
        user: "120:121",
        projectUser: "120:121",
        command: ["sleep", "10"],
      },
    }),
  );
  const catalog = app.services[ServiceName.make("app")];
  expect(catalog?.projectUser).toEqual({ name: "www-data", uid: Number(host.uid), gid: Number(host.gid) });
  expect(catalog?.processUser).toEqual({ source: "project-user", user: "www-data" });
  expect(createConfigOf(app, catalog)).toMatchObject({ userSource: "plan", user: "www-data" });
  const custom = app.services[ServiceName.make("custom")];
  expect(custom?.processUser).toEqual({
    source: "project-user",
    user: `${host.uid}:${host.gid}`,
  });
  expect(createConfigOf(app, custom)).toMatchObject({
    userSource: "plan",
    user: `${host.uid}:${host.gid}`,
  });
});
