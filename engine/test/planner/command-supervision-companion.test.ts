import { expect, test } from "bun:test";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "@lando/container-runtime/command-supervision";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  PortablePath,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { createDependencyEnvironments } from "../../src/planner/dependency-environments.ts";
import type { PlannedServiceDraft } from "../../src/planner/service-types.ts";
import type { AppFeatureServiceDraft } from "../../src/services/app-feature-types.ts";

const web = ServiceName.make("web");

test("a dependency-environment job is never supervised", () => {
  const appRoot = "/srv/command-supervision";
  const appMount = {
    type: "bind" as const,
    role: "app" as const,
    source: AbsolutePath.make(appRoot),
    target: PortablePath.make("/app"),
    readOnly: false,
    realization: "passthrough" as const,
    excludes: [],
    includes: [],
  };
  const draft: PlannedServiceDraft = {
    name: web,
    authoredStorage: undefined,
    hostnames: [],
    authoredArtifact: undefined,
    pullPolicy: undefined,
    authored: { byStore: new Map() },
    homeIntent: { serviceType: "node", home: false },
    logSources: [],
    routes: undefined,
    extensions: {},
    authoredCommand: "node server.mjs",
    dependencyEnvironments: [
      { kind: "deps", target: "/app/.deps", identity: { manager: "npm" }, prepare: ["prepare-deps"] },
    ],
    draft: {
      name: web,
      serviceName: "web",
      type: "node",
      serviceType: "node",
      provider: "lando" as never,
      primary: true,
      base: "lando",
      featureIds: [],
      normalizedConfig: { type: "node" } as ServiceConfig,
      environment: {},
      mounts: [],
      storage: [],
      storageOwnership: [],
      buildSteps: [],
      endpoints: [],
      dependsOn: [],
      hostAliases: [],
    } satisfies AppFeatureServiceDraft,
  };
  const environments = createDependencyEnvironments({
    appRoot,
    appSlug: "command-supervision",
    providerCapabilities: TestRuntimeProvider.capabilities,
    plannedServiceDrafts: [draft],
  });
  const consumer: ServicePlan = {
    name: web,
    type: "node",
    provider: "lando" as never,
    artifact: { kind: "ref", ref: "node:22" },
    command: "node server.mjs",
    environment: {},
    mounts: [appMount],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: { runtime: 4, resolvedAt: "2026-01-01T00:00:00Z", source: "test" } as never,
    extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" },
  };
  const prepared = environments.prepare(consumer, draft);
  if (prepared instanceof LandofileValidationError) throw prepared;
  environments.consumers.set(web, prepared);
  const jobs = environments.finish();
  if (jobs instanceof LandofileValidationError) throw jobs;
  const job = jobs.get(ServiceName.make("deps-env"));
  expect(job?.command).toEqual(["prepare-deps", "root"]);
  expect(job?.extensions[COMMAND_SUPERVISION_EXTENSION_KEY]).toBeUndefined();
  expect(prepared.extensions[COMMAND_SUPERVISION_EXTENSION_KEY]).toBe("service-run");
});
