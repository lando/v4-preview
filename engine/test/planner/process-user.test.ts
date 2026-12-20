import { describe, expect, test } from "bun:test";
import { userInfo } from "node:os";
import { libpodLifecycleDialect } from "@lando/container-runtime/dialect";
import { describeServiceCreate } from "@lando/container-runtime/service-create-description";
import { definePlugin } from "@lando/sdk/plugins";
import {
  AbsolutePath,
  type AppPlanBase,
  PluginManifest,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { resolveServiceProcessUser } from "../../src/planner/process-user.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { selectCommandIdentity } from "../../src/services/execution-identity.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { fileSyncEngineLayer } from "../file-sync-engine.ts";
import { planApp } from "../plan-app.ts";

const appName = ServiceName.make("app");
const command = ["sleep", "10"];
const keepId = {
  ...TestRuntimeProvider.capabilities,
  artifactBuild: true,
  projectUserMapping: "userns-keep-id" as const,
};

const plan = (
  services: Record<string, unknown>,
  options: {
    readonly capabilities?: typeof TestRuntimeProvider.capabilities;
    readonly registry?: typeof Registry.layer;
  } = {},
) =>
  compileTestLandofile({ name: "process-user", services }, "/srv/process-user").pipe(
    Effect.flatMap((landofile) =>
      planApp(
        { purpose: "create", landofile, providerCapabilities: options.capabilities ?? keepId },
        Layer.merge(
          options.registry ?? Registry.layer,
          fileSyncEngineLayer({ ...TestFileSyncEngine, id: "mutagen" }),
        ),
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
  const projectUser = { name: "www-data", uid: 33, gid: 33 };
  const numericCreateSubstitution = { uid: 120, gid: 121 };

  test("Given a clone-local user, Then it wins even when it matches the remapped numeric pair", () => {
    expect(
      resolveServiceProcessUser({
        cloneLocalUser: "120:121",
        composedUser: "120:121",
        numericCreateSubstitution,
        projectUser,
        authoredProcess: true,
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
          authoredProcess: true,
        }),
      ).toEqual({ source: "project-user", user: "33:33" });
    },
  );

  test("Given another composed user, Then it wins over the project user", () => {
    expect(
      resolveServiceProcessUser({
        composedUser: "root",
        numericCreateSubstitution,
        projectUser,
        authoredProcess: true,
      }),
    ).toEqual({ source: "user", user: "root" });
  });

  test.each([
    ["an authored command, derived worker, or clone", true],
    ["an image launcher or entrypoint-only override", false],
  ] as const)(
    "Given no composed user for %s, Then the authored-process default is %s",
    (_label, authoredProcess) => {
      expect(
        resolveServiceProcessUser({
          projectUser,
          authoredProcess,
        }),
      ).toEqual(
        authoredProcess ? { source: "project-user", user: "www-data" } : { source: "image" },
      );
    },
  );

  test("Given an authored process without a realized project user, Then the image default applies", () => {
    expect(resolveServiceProcessUser({ authoredProcess: true })).toEqual({ source: "image" });
  });
});

test("an authored PHP command runs as the realized project user while the stock launcher keeps its identity", async () => {
  const app = await Effect.runPromise(
    plan({
      app: { type: "php:8.3", via: "cli", command },
      stock: { type: "php:8.3" },
    }),
  );
  const authored = app.services[appName];
  expect(authored?.processUser).toEqual({ source: "project-user", user: "www-data" });
  expect(createConfigOf(app, authored)).toMatchObject({ userSource: "plan", user: "www-data" });
  expect(authored?.home).toMatchObject({ state: "persisted", target: "/var/www" });
  expect(app.services[ServiceName.make("stock")]?.processUser).toEqual({ source: "image" });
  expect(createConfigOf(app, app.services[ServiceName.make("stock")])).toMatchObject({
    userSource: "image",
  });
});

test("an authored entrypoint alone keeps the image process identity", async () => {
  const app = await Effect.runPromise(plan({ app: { type: "php:8.3", entrypoint: ["custom-entrypoint"] } }));
  expect(app.services[appName]?.processUser).toEqual({ source: "image" });
  expect(createConfigOf(app, app.services[appName])).toMatchObject({ userSource: "image" });
});

test.each(["root", "nobody", "www-data"])(
  "an authored process user (%s) wins over the project-user default",
  async (user) => {
    const app = await Effect.runPromise(
      plan({ app: { type: "php:8.3", via: "cli", user, projectUser: "www-data", command } }),
    );
    expect(app.services[appName]?.processUser).toEqual({ source: "user", user });
    expect(createConfigOf(app, app.services[appName])).toMatchObject({ userSource: "plan", user });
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
    plan(
      { app: { type: type.id, command } },
      { registry: Registry.layerWith({ app: false, user: false }, [...bundledPluginModules(), plugin]) },
    ),
  );
  const service = app.services[appName];
  expect(service?.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
  expect(service?.processUser).toEqual({ source: "user", user: "appuser" });
  expect(createConfigOf(app, service)).toMatchObject({ userSource: "plan", user: "appuser" });
});

test.each(["nginx", "static"])(
  "a launcher-scoped %s type drops its implicit project user for an authored command",
  async (type) => {
    const app = await Effect.runPromise(plan({ app: { type, command: ["sh", "-c", "serve"] } }));
    const service = app.services[appName];
    expect(service?.projectUserExplanation?.state).toBe("unresolved");
    expect(service?.processUser).toEqual({ source: "image" });
    expect(createConfigOf(app, service)).toMatchObject({ userSource: "image" });
  },
);

test("an explicit project user on a launcher type still governs an authored command", async () => {
  const app = await Effect.runPromise(
    plan({ app: { type: "nginx", projectUser: "nginx", command: ["sh", "-c", "serve"] } }),
  );
  expect(app.services[appName]?.processUser).toEqual({ source: "project-user", user: "nginx" });
  expect(createConfigOf(app, app.services[appName])).toMatchObject({
    userSource: "plan",
    user: "nginx",
  });
});

test.each(["unsupported", "opted-out"] as const)(
  "an authored command keeps the image identity when project-user mapping is %s",
  async (state) => {
    const projectUser = state === "opted-out" ? { projectUser: false } : {};
    const unsupported = { ...keepId, projectUserMapping: "unsupported", bindOwnership: "unknown" } as const;
    const services = { app: { type: "php:8.3", via: "cli", command, ...projectUser } };
    const capabilities = state === "unsupported" ? unsupported : keepId;
    const app = await Effect.runPromise(plan(services, { capabilities }));
    const service = app.services[appName];
    expect(service?.projectUser).toBeUndefined();
    expect(service?.processUser).toEqual({ source: "image" });
    expect(createConfigOf(app, service)).toMatchObject({ userSource: "image" });
  },
);

test.each([
  ["stock launcher", {}, { userSource: "image" }],
  ["authored command", { command }, { userSource: "plan", user: "adminer" }],
] as const)("Adminer selects the process user for its %s", async (_label, process, expected) => {
  const services = {
    appserver: { type: "php:8.3", sqlite: { path: "data/site.sqlite" } },
    adminer: { type: "adminer", ...process },
  };
  const app = await Effect.runPromise(plan(services));
  const service = app.services[ServiceName.make("adminer")];
  expect(service?.projectUser).toEqual({ name: "adminer", uid: 100, gid: 101 });
  expect(createConfigOf(app, service)).toMatchObject(expected);
});

test("schedule sidecars default to the project user and honor each job's explicit user and sidecar name", async () => {
  const app = await Effect.runPromise(
    plan({
      appserver: {
        type: "php:8.3",
        via: "cli",
        schedule: [
          { name: "inherit", every: "@hourly", run: "true" },
          { name: "as-root", every: "@hourly", run: "true", user: "root" },
          { name: "as-www-data", every: "@hourly", run: "true", user: "www-data" },
        ],
      },
    }),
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

test("a root sshd command with an explicit project user keeps exec on www-data", async () => {
  const app = await Effect.runPromise(
    plan({
      sshd: {
        type: "php:8.4",
        via: "cli",
        user: "root",
        projectUser: "www-data",
        command: "mkdir -p /run/sshd && exec /usr/sbin/sshd -D -e",
      },
    }),
  );
  const service = app.services[ServiceName.make("sshd")];
  expect(service?.user).toBe("root");
  expect(service?.processUser).toEqual({ source: "user", user: "root" });
  expect(createConfigOf(app, service)).toMatchObject({ userSource: "plan", user: "root" });
  expect(selectCommandIdentity({ service })).toMatchObject({ user: "www-data" });
  expect(service?.home).toMatchObject({ state: "persisted", target: "/var/www" });
});

const host = userInfo();
const hostIsUsable = host.uid !== 0 && host.gid !== 0;

test.skipIf(!hostIsUsable)(
  "image renumbering runs an authored PHP command by account name and a numeric custom user by host ids",
  async () => {
    const app = await Effect.runPromise(
      plan(
        {
          app: { type: "php:8.3", via: "cli", command },
          custom: { image: "example.test/custom:1", user: "120:121", projectUser: "120:121", command },
        },
        { capabilities: { ...keepId, projectUserMapping: "image-renumber", bindOwnership: "host-ids" } },
      ),
    );
    const catalog = app.services[appName];
    expect(catalog?.projectUser).toEqual({ name: "www-data", uid: host.uid, gid: host.gid });
    expect(catalog?.processUser).toEqual({ source: "project-user", user: "www-data" });
    expect(createConfigOf(app, catalog)).toMatchObject({ userSource: "plan", user: "www-data" });
    expect(app.services[ServiceName.make("custom")]?.processUser).toEqual({
      source: "project-user",
      user: `${host.uid}:${host.gid}`,
    });
    expect(createConfigOf(app, app.services[ServiceName.make("custom")])).toMatchObject({
      userSource: "plan",
      user: `${host.uid}:${host.gid}`,
    });
  },
);
