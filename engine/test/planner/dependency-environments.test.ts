import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import { AbsolutePath, PortablePath, type ProviderCapabilities, ServiceName } from "@lando/sdk/schema";
import { PluginRegistry, type ServiceFeatureDefinition, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { serviceFeatureBuildSteps } from "../../src/planner/extensions.ts";
import { projectUserRenumberStepId } from "../../src/planner/project-user.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const VITE = "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";
const WEB = ServiceName.make("web");
const withRoot = async (use: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-dependency-env-"));
  try {
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const dependencyServiceTypeId = "fixture-dependencies";
const dependencyBuildStep = {
  id: "fixture-node-build",
  phase: "build",
  command: ["true"],
  user: "node",
} as const;
const dependencyFeature: ServiceFeatureDefinition = {
  id: "fixture-dependencies.feature",
  priority: 100,
  declareEndpoints: () =>
    Effect.succeed([{ kind: "internal" as const, protocol: "http" as const, port: 3000, name: "http" }]),
  apply: (ctx) =>
    Effect.sync(() => {
      ctx.setArtifact({ kind: "ref", ref: "node:22" });
      ctx.setAppMount({
        source: AbsolutePath.make(ctx.appRoot),
        target: PortablePath.make("/app"),
        readOnly: false,
        excludes: [],
        includes: [],
      });
      ctx.addEnv("AUTHORED", "kept");
      ctx.addBuildStep(dependencyBuildStep);
      ctx.addDependencyEnvironment({
        kind: "deps",
        target: "/app/node_modules",
        identity: { toolchain: "node" },
        prepare: ["true"],
      });
      ctx.defaultEnvFromPrimaryRouteHostname(VITE);
    }),
};
const dependencyServiceType: ServiceType = {
  id: dependencyServiceTypeId,
  name: dependencyServiceTypeId,
  base: "l337",
  schema: Schema.Unknown,
  identity: { defaultUser: "root", homes: {}, projectUser: { name: "node", uid: 1000, gid: 1000 } },
  resolve: (input) =>
    Effect.succeed({
      base: "l337" as const,
      normalizedConfig: input.service,
      features: [{ id: dependencyFeature.id, config: {} }],
    }),
};

const planDependencyApp = async (
  root: string,
  document: unknown,
  providerCapabilities: ProviderCapabilities = TestRuntimeProvider.capabilities,
  hostIds = { uid: "1200", gid: "1201" },
) => {
  const landofile = await Effect.runPromise(compileTestLandofile(document, root));
  return Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      return yield* planApp(
        {
          purpose: "create",
          landofile,
          providerCapabilities,
          appRoot: root,
          host: { os: "linux", user: "tester", ...hostIds, home: "/home/tester", arch: "x64" },
        },
        Layer.succeed(PluginRegistry, {
          ...registry,
          loadServiceType: () => Effect.succeed(dependencyServiceType),
          loadServiceFeature: () => Effect.succeed({ definition: dependencyFeature, pluginId: "test" }),
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer))),
  );
};

test("keeps a planner-filled hostname out of the routeless dependency prepare job", async () => {
  await withRoot(async (root) => {
    // Given
    const document = {
      name: "dep-app",
      services: {
        web: {
          type: dependencyServiceTypeId,
          image: "node:22",
          appMount: { target: "/app" },
          environment: { KEEP: "authored" },
        },
      },
    };

    // When
    const plan = await planDependencyApp(root, document);

    // Then
    expect(plan.services[WEB]?.environment[VITE]).toBe("web.dep-app.lndo.site");
    const job = plan.services[ServiceName.make("deps-env")];
    expect(job).toBeDefined();
    expect(job?.environment).not.toHaveProperty(VITE);
    expect(job?.environment).toMatchObject({ AUTHORED: "kept", KEEP: "authored" });
  });
});

test.each([
  ["image-renumber", "node", "1200", "1201", "1200:1201"],
  ["image-renumber", "node", "1000", "1000", "1000:1000"],
  ["userns-keep-id", "node", "1200", "1201", "1000:1000"],
  ["image-renumber", false, "1200", "1201", "root"],
] as const)(
  "dependency job with %s and projectUser %s on host %s:%s",
  async (mapping, projectUser, uid, gid, owner) => {
    await withRoot(async (root) => {
      const plan = await planDependencyApp(
        root,
        { name: "dep-app", services: { web: { type: dependencyServiceTypeId, projectUser } } },
        {
          ...TestRuntimeProvider.capabilities,
          artifactBuild: true,
          bindOwnership: mapping === "image-renumber" ? "host-ids" : "root-is-host-user",
          projectUserMapping: mapping,
        },
        { uid, gid },
      );
      const consumer = plan.services[WEB];
      const job = plan.services[ServiceName.make("deps-env")];
      if (!consumer || !job) throw new Error("Missing dependency fixture services");

      const renumber = projectUser !== false && mapping === "image-renumber";
      expect(job.projectUser).toEqual(consumer.projectUser);
      expect(job.extensions[PROJECT_USER_MAPPING_EXTENSION_KEY]).toBe(renumber ? mapping : undefined);
      expect(job.processUser).toEqual({ source: "user", user: "root" });
      expect(job.command).toEqual(["true", owner]);

      const steps = serviceFeatureBuildSteps(job.extensions);
      expect(steps).toContainEqual(dependencyBuildStep);
      expect(steps.map((step) => step.id)).toEqual(
        renumber && (uid !== "1000" || gid !== "1000")
          ? [projectUserRenumberStepId, dependencyBuildStep.id]
          : [dependencyBuildStep.id],
      );
      const volume = consumer.mounts.find((mount) => mount.target === "/app/node_modules");
      if (volume?.type !== "volume") throw new Error("Missing dependency volume");
      expect(job.mounts.find((mount) => mount.target === volume.target)).toMatchObject({
        type: "volume",
        store: volume.store,
        readOnly: false,
      });
    });
  },
);
