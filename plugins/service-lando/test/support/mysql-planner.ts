import { expect } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import type { LandofileShape } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { services } from "../../src/index.ts";
import { compileTestLandofile } from "./compiled-landofile.ts";

const providerCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "native",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: true,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native",
  routeProvider: true,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: true,
  composeSpec: "native",
  providerExtensions: ["compose", "labels", "registryCredentials"],
} as const;

const registryLayer = Layer.merge(services, PluginRegistryLayer.layer);

export const planMysqlApp = (servicesInput: NonNullable<LandofileShape["services"]>) =>
  Effect.runPromise(
    planWithCapabilities(
      compileTestLandofile({ name: "mysql-versions", runtime: 4, services: servicesInput }),
      providerCapabilities,
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(registryLayer),
    ),
  );

/** The start of the launcher that checks authored server options before a first start. */
export const CHECKED_MYSQLD_LAUNCHER: readonly string[] = [
  "sh",
  "-c",
  expect.stringMatching(/--validate-config \|\| exit 1[\s\S]*exec docker-entrypoint\.sh mysqld "\$@"$/u),
  "lando-mysql",
];
