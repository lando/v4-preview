import { describe, expect, test } from "bun:test";

import { AppFeatureCloneError, LandofileValidationError } from "@lando/sdk/errors";
import { definePlugin } from "@lando/sdk/plugins";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  LogSourceId,
  PluginManifest,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type {
  AppFeatureDefinition,
  ClonedServiceRequest,
  ServiceBuildStepIntent,
  ServiceFeatureDefinition,
  ServiceType,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Effect, Option, Predicate, Schema } from "effect";

import { SERVICE_FEATURES_EXTENSION_KEY } from "../../src/planner/extensions.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { LANDO_BASE_DEFAULT_FEATURE_IDS } from "../../src/services/base/lando.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const cloneFeature = (request: ClonedServiceRequest): AppFeatureDefinition => ({
  id: "test.clone",
  priority: 500,
  selectors: { names: [request.from] },
  apply: (ctx) =>
    Effect.sync(() => {
      ctx.addClonedService(request);
    }),
});

const entrypointFeature: ServiceFeatureDefinition = {
  id: "test.entrypoint",
  priority: 100,
  apply: (ctx) =>
    Effect.sync(() => {
      if (ctx.normalizedConfig.entrypoint !== undefined) ctx.setEntrypoint(ctx.normalizedConfig.entrypoint);
      // Authored `user:` becomes the planned process user, as the stock process feature does.
      if (ctx.normalizedConfig.user !== undefined) ctx.setUser(ctx.normalizedConfig.user);
    }),
};

/** Minimal app-source feature so a project user has host content to own. */
const appMountFeature: ServiceFeatureDefinition = {
  id: "lando.app-mount",
  priority: 800,
  apply: (ctx) =>
    Effect.sync(() => {
      const authored = ctx.normalizedConfig.appMount;
      if (authored === undefined || authored === false) return;
      const target = typeof authored === "string" ? authored : (authored.target ?? "/app");
      ctx.setAppMount({
        source: AbsolutePath.make(ctx.appRoot),
        target: PortablePath.make(target),
        readOnly: false,
        excludes: [],
        includes: [],
      });
    }),
};

const clonedServiceType: ServiceType = {
  id: "cloned",
  name: "cloned",
  base: "l337",
  schema: Schema.Unknown,
  versions: ["3.22"],
  artifacts: { "3.22": "alpine:3.22" },
  identity: {
    defaultUser: "node",
    homes: {
      node: AbsoluteContainerPath.make("/home/node"),
      root: AbsoluteContainerPath.make("/root"),
    },
  },
  resolve: ({ service }) =>
    Effect.succeed({
      base: "l337",
      normalizedConfig: service,
      features: [{ id: entrypointFeature.id }],
    }),
};

const homeServiceType: ServiceType = {
  ...clonedServiceType,
  id: "cloned-home",
  name: "cloned-home",
  identity: {
    defaultUser: "node",
    homes: {
      node: AbsoluteContainerPath.make("/home/node"),
      root: AbsoluteContainerPath.make("/root"),
      "www-data": AbsoluteContainerPath.make("/var/www"),
    },
    projectUser: { name: "www-data", uid: 33, gid: 33 },
    preparedHomes: ["node", "www-data"],
  },
  resolve: ({ service }) =>
    Effect.succeed({
      base: "l337",
      normalizedConfig: service,
      features: [{ id: entrypointFeature.id }, { id: appMountFeature.id }],
    }),
};

const redirectLogServiceType: ServiceType = {
  ...clonedServiceType,
  id: "cloned-logs",
  name: "cloned-logs",
  base: "lando",
  resolve: ({ service }) =>
    Effect.succeed({
      base: "lando",
      normalizedConfig: service,
      features: [{ id: entrypointFeature.id }],
      logSources: [
        {
          id: LogSourceId.make("access"),
          path: AbsolutePath.make("/var/log/access.log"),
          stream: "stdout",
          strategy: "redirect",
          required: false,
          timestamps: false,
        },
      ],
    }),
};

const distrolessServiceType: ServiceType = {
  ...clonedServiceType,
  id: "cloned-distroless",
  name: "cloned-distroless",
  artifacts: { "3.22": "gcr.io/distroless/static" },
};

/** Base lando seeds its bundled feature stack; this test supplies inert doubles for it. */
const landoBaseFeatureStubs: ReadonlyArray<ServiceFeatureDefinition> = LANDO_BASE_DEFAULT_FEATURE_IDS.map(
  (id) => ({ id, priority: 100, apply: () => Effect.void }),
);

const testServiceFeatures = new Map<string, ServiceFeatureDefinition>([
  ...landoBaseFeatureStubs.map((feature) => [feature.id, feature] as const),
  [appMountFeature.id, appMountFeature],
  [entrypointFeature.id, entrypointFeature],
]);

const pluginFor = (feature: AppFeatureDefinition) =>
  definePlugin({
    name: "@test/cloned-service",
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: "@test/cloned-service",
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      contributes: {
        serviceTypes: [
          clonedServiceType.id,
          homeServiceType.id,
          redirectLogServiceType.id,
          distrolessServiceType.id,
        ],
        serviceFeatures: [...LANDO_BASE_DEFAULT_FEATURE_IDS, entrypointFeature.id],
        appFeatures: [feature.id],
      },
    }),
    serviceTypes: new Map([
      [clonedServiceType.id, clonedServiceType],
      [homeServiceType.id, homeServiceType],
      [redirectLogServiceType.id, redirectLogServiceType],
      [distrolessServiceType.id, distrolessServiceType],
    ]),
    serviceFeatures: testServiceFeatures,
    appFeatures: new Map([[feature.id, feature]]),
  });

const planWithClone = (
  document: Record<string, unknown>,
  feature: AppFeatureDefinition,
  providerCapabilities = TestRuntimeProvider.capabilities,
) =>
  Effect.gen(function* () {
    const landofile = yield* compileTestLandofile(document, "/srv/clones");
    return yield* planApp(
      { purpose: "create", landofile, providerCapabilities },
      Registry.layerWith({ app: false, user: false }, [pluginFor(feature)]),
    );
  });

const cloneRequest: ClonedServiceRequest = {
  from: "web",
  name: "web-schedule",
  command: ["/run/lando/helper/engines/lando-scheduler", "schedule-serve"],
};

const web = {
  type: "cloned:3.22",
  appMount: "/app",
  storage: ["/app/vendor"],
  mounts: [{ source: ".", target: "/src", excludes: ["vendor"] }],
  networks: { default: { aliases: ["db-alias"] } },
  build: { artifact: ["echo artifact"], app: ["composer install"] },
  endpoints: [{ kind: "published", protocol: "http", port: 80, publication: { hostPort: 8099 } }],
  hostnames: ["web.example.internal"],
  routes: ["app.lndo.site"],
  healthcheck: { command: "true" },
};

const volumeStores = (service: ServicePlan): ReadonlyArray<string> =>
  service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])).sort();

const buildSteps = (service: ServicePlan): ReadonlyArray<ServiceBuildStepIntent> => {
  const extension = service.extensions[SERVICE_FEATURES_EXTENSION_KEY];
  if (!Predicate.isObject(extension)) return [];
  const steps = extension.buildSteps;
  return Array.isArray(steps) ? (steps as ReadonlyArray<ServiceBuildStepIntent>) : [];
};

const homeStore = (service: ServicePlan): string | undefined =>
  service.home?.state === "persisted" ? service.home.store : undefined;

describe("cloned services in a planned app", () => {
  test("does not elect a clone named web", async () => {
    const plan = await Effect.runPromise(
      planWithClone(
        { name: "clones", services: { app: { type: "cloned:3.22" } } },
        cloneFeature({ ...cloneRequest, from: "app", name: "web" }),
      ),
    );
    expect(Object.keys(plan.services).sort()).toEqual(["app", "web"]);
    expect(plan.primaryService).toBe(ServiceName.make("app"));
  });

  test("shares the parent's stores and gains no listeners, routes, aliases, or app build", async () => {
    const app = await Effect.runPromise(
      planWithClone({ name: "clones", services: { web } }, cloneFeature(cloneRequest)),
    );
    const parent = app.services[ServiceName.make("web")];
    const clone = app.services[ServiceName.make("web-schedule")];
    if (parent === undefined || clone === undefined) throw new Error("expected both services");
    const stores = volumeStores(parent);

    expect(stores.length).toBeGreaterThan(0);
    expect(volumeStores(clone)).toEqual(stores);
    expect(stores.some((store) => store.includes("--web--shadow--"))).toBe(true);
    expect(stores.some((store) => store.includes("--web--storage--"))).toBe(true);
    expect(homeStore(clone)).toBe(homeStore(parent));
    // Generated companions share the parent's stores without claiming root initialization.
    expect(
      clone.mounts.filter((mount) => mount.type === "volume" && mount.initialization !== undefined),
    ).toEqual([]);

    expect(buildSteps(parent).map((step) => step.phase)).toEqual(["build", "app"]);
    expect(buildSteps(clone).map((step) => step.phase)).toEqual(["build"]);

    expect(parent.endpoints).toContainEqual(
      expect.objectContaining({ kind: "published", publication: { hostPort: 8099 } }),
    );
    expect(clone.endpoints).toEqual([]);
    expect(clone.routes).toEqual([]);
    expect(app.routes.map((route) => String(route.service))).toEqual(["web"]);
    expect(app.routes.some((route) => route.hostname === "app.lndo.site")).toBe(true);

    expect(app.networking?.perAppBridge?.aliases?.[ServiceName.make("web")]).toEqual(["db-alias"]);
    expect(app.networking?.perAppBridge?.aliases?.[ServiceName.make("web-schedule")]).toBeUndefined();
    expect(app.networking?.sharedNetworkMembership?.aliases[ServiceName.make("web-schedule")]).toEqual([
      "web-schedule.clones.internal",
    ]);

    expect(clone.healthcheck).toEqual({
      kind: "none",
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    });
    expect(clone.readiness).toBeUndefined();
    expect(clone.certs).toBeUndefined();
  });

  test("runs exactly the requested command, ignoring the parent entrypoint", async () => {
    const withEntrypoint = { ...web, entrypoint: ["node", "server.js"] };
    const argvPlan = await Effect.runPromise(
      planWithClone({ name: "clones", services: { web: withEntrypoint } }, cloneFeature(cloneRequest)),
    );
    const argvParent = argvPlan.services[ServiceName.make("web")];
    const argvClone = argvPlan.services[ServiceName.make("web-schedule")];
    if (argvParent === undefined || argvClone === undefined) throw new Error("expected both services");

    expect(argvParent.entrypoint).toEqual(["node", "server.js"]);
    expect(argvClone.entrypoint).toEqual(cloneRequest.command);
    expect(argvClone).not.toHaveProperty("command");

    const stringPlan = await Effect.runPromise(
      planWithClone(
        { name: "clones", services: { web: withEntrypoint } },
        cloneFeature({ ...cloneRequest, command: "echo hello" }),
      ),
    );
    const stringClone = stringPlan.services[ServiceName.make("web-schedule")];
    if (stringClone === undefined) throw new Error("expected the clone");
    expect(stringClone.entrypoint).toEqual(["sh", "-c", "echo hello"]);
    expect(stringClone).not.toHaveProperty("command");
  });

  test("disables the healthcheck when the parent has none", async () => {
    const app = await Effect.runPromise(
      planWithClone(
        { name: "clones", services: { web: { type: "cloned:3.22" } } },
        cloneFeature(cloneRequest),
      ),
    );
    const clone = app.services[ServiceName.make("web-schedule")];
    if (clone === undefined) throw new Error("expected the clone");
    expect(clone.healthcheck).toEqual({
      kind: "none",
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
    });
    expect(clone.readiness).toBeUndefined();
  });

  test("a user override keeps the parent image steps and drops home persistence", async () => {
    const preparedWeb = {
      type: "cloned-home:3.22",
      appMount: "/app",
      build: { artifact: ["echo artifact"] },
    };
    const inherit = { ...cloneRequest, name: "web-inherit" };
    const extraStep: ServiceBuildStepIntent = {
      id: "clone.extra",
      phase: "build",
      command: ["echo", "extra"],
    };
    const override = { ...cloneRequest, name: "web-other", user: "www-data", extraBuildSteps: [extraStep] };
    const feature: AppFeatureDefinition = {
      id: "test.clone",
      priority: 500,
      selectors: { names: ["web"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addClonedService(inherit);
          ctx.addClonedService(override);
        }),
    };
    const app = await Effect.runPromise(
      planWithClone({ name: "clones", services: { web: preparedWeb } }, feature, {
        ...TestRuntimeProvider.capabilities,
        artifactBuild: true,
      }),
    );
    const parent = app.services[ServiceName.make("web")];
    const shared = app.services[ServiceName.make("web-inherit")];
    const own = app.services[ServiceName.make("web-other")];
    if (parent === undefined || shared === undefined || own === undefined)
      throw new Error("expected all three services");

    const homeMount = (service: ServicePlan) =>
      service.mounts.find(
        (mount): mount is Extract<ServicePlan["mounts"][number], { readonly type: "volume" }> =>
          mount.type === "volume" && mount.store === homeStore(service),
      );
    expect(homeMount(parent)).toMatchObject({
      initialization: { owner: "user", user: "node", mode: 0o755 },
    });
    expect(homeMount(shared)).toMatchObject({
      store: homeStore(parent),
      target: homeMount(parent)?.target,
    });
    expect(homeMount(shared)?.initialization).toBeUndefined();
    expect(buildSteps(shared)).toEqual(buildSteps(parent));
    expect(homeStore(shared)).toBe(homeStore(parent));

    const parentImageSteps = buildSteps(parent).filter((step) => step.phase !== "app");
    const imageShape = (step: ServiceBuildStepIntent) => ({
      id: step.id,
      phase: step.phase,
      command: step.command,
    });
    expect(buildSteps(own).map(imageShape)).toEqual([
      ...parentImageSteps.map(imageShape),
      imageShape(extraStep),
    ]);
    expect(own.home).toEqual({ state: "disabled" });
    expect(homeStore(own)).toBeUndefined();
    const parentHomeStore = homeStore(parent);
    expect(
      volumeStores(own).some((store) => store === parentHomeStore),
      "a user override must not mount the parent home store",
    ).toBe(false);
  });

  test.each([
    ["an implicit catalog default", undefined],
    ["an authored project user", "www-data"],
  ] as const)("keeps %s on a sidecar that overrides the job user", async (_label, authored) => {
    const feature: AppFeatureDefinition = {
      id: "test.clone",
      priority: 500,
      selectors: { names: ["web"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addClonedService({ ...cloneRequest, name: "web-schedule", user: "www-data" });
        }),
    };
    const app = await Effect.runPromise(
      planWithClone(
        {
          name: "clones",
          services: {
            web: {
              type: "cloned-home:3.22",
              appMount: "/app",
              ...(authored === undefined ? {} : { projectUser: authored }),
            },
          },
        },
        feature,
        { ...TestRuntimeProvider.capabilities, projectUserMapping: "userns-keep-id", artifactBuild: true },
      ),
    );
    const parent = app.services[ServiceName.make("web")];
    const sidecar = app.services[ServiceName.make("web-schedule")];
    if (parent === undefined || sidecar === undefined) throw new Error("expected both services");
    expect(parent.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
    expect(sidecar.projectUser).toEqual(parent.projectUser);
  });

  test("a sidecar without a user override also keeps the parent mapping", async () => {
    const app = await Effect.runPromise(
      planWithClone(
        { name: "clones", services: { web: { type: "cloned-home:3.22", appMount: "/app" } } },
        cloneFeature(cloneRequest),
        { ...TestRuntimeProvider.capabilities, projectUserMapping: "userns-keep-id", artifactBuild: true },
      ),
    );
    const parent = app.services[ServiceName.make("web")];
    const sidecar = app.services[ServiceName.make("web-schedule")];
    if (parent === undefined || sidecar === undefined) throw new Error("expected both services");
    expect(sidecar.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
  });

  test("a clone never re-claims a Compose host publication", async () => {
    const app = await Effect.runPromise(
      planWithClone(
        { name: "clones", services: { web: { type: "cloned:3.22", ports: ["8099:80"] } } },
        cloneFeature(cloneRequest),
      ),
    );
    const parent = app.services[ServiceName.make("web")];
    const clone = app.services[ServiceName.make("web-schedule")];
    if (parent === undefined || clone === undefined) throw new Error("expected both services");

    expect(parent.endpoints).toContainEqual(
      expect.objectContaining({ kind: "published", publication: { hostPort: 8099 } }),
    );
    expect(clone.endpoints).toEqual([]);
  });

  test.each([
    ["hostname", { hostnames: ["taken"] }],
    ["network alias", { networks: { default: { aliases: ["taken"] } } }],
  ] as const)("rejects a clone name that collides with an authored %s", async (_label, api) => {
    const result = await Effect.runPromiseExit(
      planWithClone(
        { name: "clones", services: { web, api: { type: "cloned:3.22", ...api } } },
        cloneFeature({ ...cloneRequest, name: "Taken" }),
      ),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const failure = Cause.findErrorOption(result.cause);
    expect(Option.isSome(failure)).toBe(true);
    if (Option.isNone(failure)) return;
    expect(failure.value).toBeInstanceOf(LandofileValidationError);
    if (!(failure.value instanceof LandofileValidationError)) return;
    expect(failure.value.cause).toBeInstanceOf(AppFeatureCloneError);
    if (!(failure.value.cause instanceof AppFeatureCloneError)) return;
    expect(failure.value.cause.reason).toBe("name-collision");
    expect(failure.value.cause.service).toBe("Taken");
    expect(failure.value.cause.from).toBe("web");
    expect(failure.value.message).toContain("taken");
    expect(failure.value.remediation).toContain("taken");
  });

  const canary = "s3cr3t-canary";
  const credentialedStep: ServiceBuildStepIntent = {
    id: "feature.tool",
    phase: "build",
    command: ["make", "-C", "/opt/tool"],
    acquisitions: [
      {
        kind: "git",
        url: `https://deploy:${canary}@git.example.test/tool.git`,
        contextName: "feature-tool",
        destination: "/opt/tool",
      },
    ],
  };
  test.each([
    [
      "addBuildStep",
      {
        id: "test.step",
        priority: 500,
        selectors: { names: ["web"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addBuildStep(credentialedStep));
          }),
      } satisfies AppFeatureDefinition,
    ],
    [
      "addClonedService extraBuildSteps",
      cloneFeature({ ...cloneRequest, extraBuildSteps: [credentialedStep] }),
    ],
  ] as const)(
    "an app feature's %s git acquisition with credentials fails planning",
    async (_path, feature) => {
      // Given an app feature that declares a credentialed git source
      const document = { name: "clones", services: { web: { type: "cloned:3.22" } } };

      // When
      const exit = await Effect.runPromiseExit(
        planWithClone(document, feature, { ...TestRuntimeProvider.capabilities, artifactBuild: true }),
      );

      // Then planning fails before any plan holds the locator, without repeating it
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      const rendered = `${JSON.stringify(exit.cause)} ${Cause.pretty(exit.cause)}`;
      expect(rendered).toContain("feature.tool declares a source acquisition");
      expect(rendered).not.toContain(canary);
    },
  );

  const claimedStep: ServiceBuildStepIntent = { id: "authored-artifact:9", phase: "build", command: "env" };
  test.each([
    [
      "addBuildStep",
      {
        id: "test.step",
        priority: 500,
        selectors: { names: ["web"] },
        apply: (ctx) =>
          Effect.sync(() => {
            ctx.forEachMutable((service) => service.addBuildStep(claimedStep));
          }),
      } satisfies AppFeatureDefinition,
    ],
    ["addClonedService", cloneFeature({ ...cloneRequest, extraBuildSteps: [claimedStep] })],
  ] as const)("an app feature's %s cannot claim an authored step's build secrets", async (_path, feature) => {
    const exit = await Effect.runPromiseExit(
      planWithClone({ name: "clones", services: { web: { type: "cloned:3.22" } } }, feature, {
        ...TestRuntimeProvider.capabilities,
        artifactBuild: true,
      }),
    );
    if (exit._tag !== "Failure") throw new Error("expected planning to fail");
    expect(Cause.pretty(exit.cause)).toContain("authored-artifact:9");
  });

  test("clones carry no log sources and keep their own extra build steps last", async () => {
    const extraStep: ServiceBuildStepIntent = {
      id: "clone.extra",
      phase: "build",
      command: ["echo", "extra"],
    };
    const app = await Effect.runPromise(
      planWithClone(
        {
          name: "clones",
          services: { web: { type: "cloned-logs:3.22", build: { artifact: ["echo artifact"] } } },
        },
        cloneFeature({ ...cloneRequest, user: "node", extraBuildSteps: [extraStep] }),
        { ...TestRuntimeProvider.capabilities, artifactBuild: true },
      ),
    );
    const parent = app.services[ServiceName.make("web")];
    const clone = app.services[ServiceName.make("web-schedule")];
    if (parent === undefined || clone === undefined) throw new Error("expected both services");

    expect(parent.logSources?.map((source) => String(source.id))).toEqual(["access"]);
    expect(buildSteps(parent).some((step) => (step.id ?? "").startsWith("lando-log-redirect"))).toBe(true);

    expect(clone.logSources).toBeUndefined();
    const inheritedIds = buildSteps(parent)
      .filter((step) => !(step.id ?? "").startsWith("lando-log-redirect"))
      .map((step) => step.id);
    expect(buildSteps(clone).map((step) => step.id)).toEqual([...inheritedIds, extraStep.id]);
  });

  test("refuses a clone that runs a shell command on a parent image without a shell", async () => {
    // Given a parent built from distroless and a feature whose clone starts `sh`.
    const document = { name: "clones", services: { web: { type: "cloned-distroless:3.22" } } };

    // When
    const shell = await Effect.runPromiseExit(
      planWithClone(document, cloneFeature({ ...cloneRequest, requiresShell: true })),
    );
    const argv = await Effect.runPromise(planWithClone(document, cloneFeature(cloneRequest)));

    // Then the shell clone fails planning, and the argv-only clone plans on the same parent.
    const failure = shell._tag === "Failure" ? Cause.findErrorOption(shell.cause) : Option.none();
    const cause = Option.isSome(failure) ? failure.value.cause : undefined;
    expect(cause).toBeInstanceOf(AppFeatureCloneError);
    expect(cause).toMatchObject({
      reason: "unsupported-image",
      service: "web-schedule",
      image: "gcr.io/distroless/static",
      message: expect.stringContaining("runs a shell command"),
    });
    expect(Object.keys(argv.services).sort()).toEqual(["web", "web-schedule"]);
  });

  test("rejects a clone whose derived internal name is already claimed", async () => {
    const derived = "web-schedule.clones.internal";
    const result = await Effect.runPromiseExit(
      planWithClone(
        {
          name: "clones",
          services: {
            web,
            api: { type: "cloned:3.22", hostnames: [derived] },
          },
        },
        cloneFeature(cloneRequest),
      ),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const failure = Cause.findErrorOption(result.cause);
    expect(Option.isSome(failure)).toBe(true);
    if (Option.isNone(failure)) return;
    expect(failure.value).toBeInstanceOf(LandofileValidationError);
    if (!(failure.value instanceof LandofileValidationError)) return;
    expect(failure.value.cause).toBeInstanceOf(AppFeatureCloneError);
    if (!(failure.value.cause instanceof AppFeatureCloneError)) return;
    expect(failure.value.cause.reason).toBe("name-collision");
    expect(failure.value.cause.service).toBe("web-schedule");
    expect(failure.value.cause.from).toBe("web");
    expect(failure.value.cause.message).toContain(derived);
    expect(failure.value.cause.remediation).toContain(derived);
  });
});

describe("project-user home preparation", () => {
  test("prepares a numeric project user's persisted home that the image does not prepare", async () => {
    // No clone here: the harness only needs a feature to load the test service types.
    const inert: AppFeatureDefinition = {
      id: "test.inert",
      priority: 500,
      selectors: { names: ["web"] },
      apply: () => Effect.void,
    };
    const app = await Effect.runPromise(
      planWithClone(
        {
          name: "homes",
          services: {
            web: {
              type: "cloned-home:3.22",
              appMount: "/app",
              projectUser: "1000:1001",
              home: { path: "/home/project" },
            },
          },
        },
        inert,
        { ...TestRuntimeProvider.capabilities, projectUserMapping: "userns-keep-id", artifactBuild: true },
      ),
    );
    const service = app.services[ServiceName.make("web")];
    if (service === undefined) throw new Error("expected the web service");
    expect(service.projectUser).toEqual({ name: "1000", uid: 1000, gid: 1001 });
    expect(service.home).toMatchObject({ state: "persisted", target: "/home/project", user: "1000" });
    expect(
      service.mounts.find((mount) => mount.type === "volume" && mount.target === "/home/project"),
    ).toMatchObject({
      initialization: { owner: "user", user: "1000:1001", mode: 0o755 },
    });
  });
});

describe("build step users", () => {
  test("a userless app step keeps no user so the project user applies, while an artifact step inherits the process user", async () => {
    const inert: AppFeatureDefinition = {
      id: "test.inert",
      priority: 500,
      selectors: { names: ["web"] },
      apply: () => Effect.void,
    };
    const app = await Effect.runPromise(
      planWithClone(
        {
          name: "steps",
          services: {
            web: {
              type: "cloned-home:3.22",
              appMount: "/app",
              user: "root",
              projectUser: "www-data",
              build: { artifact: ["echo artifact"], app: ["composer install"] },
            },
          },
        },
        inert,
        { ...TestRuntimeProvider.capabilities, projectUserMapping: "userns-keep-id", artifactBuild: true },
      ),
    );
    const service = app.services[ServiceName.make("web")];
    if (service === undefined) throw new Error("expected the web service");
    expect(service.projectUser).toEqual({ name: "www-data", uid: 33, gid: 33 });
    const steps = buildSteps(service);
    const artifact = steps.find((step) => step.phase === "build");
    const appStep = steps.find((step) => step.phase === "app");
    expect(artifact?.user).toBe("root");
    expect(appStep).toBeDefined();
    expect(appStep?.user).toBeUndefined();
  });
});
