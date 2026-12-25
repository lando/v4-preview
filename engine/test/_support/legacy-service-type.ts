import type { ServiceConfig, ServicePlan } from "@lando/sdk/schema";
import type {
  ServiceFeatureDefinition,
  ServiceType,
  ServiceTypeInput,
  ServiceTypeResolution,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";

interface ServicePlanInput {
  readonly name: string;
  readonly service: ServiceConfig;
  readonly appRoot: string;
  readonly appName?: string;
  readonly provider?: ServicePlan["provider"];
  readonly metadata: { readonly resolvedAt: string; readonly source: string; readonly runtime: 4 };
}

export interface MakeLegacyServiceTypeFakeOptions {
  readonly id: string;
  readonly name?: string;
  readonly base?: "l337" | "lando";
  readonly normalizeConfig?: (service: ServiceConfig) => ServiceConfig;
  readonly toServicePlan: (input: ServicePlanInput) => ServicePlan;
}

export interface ServiceTypeFake extends ServiceType {
  readonly testFeature: ServiceFeatureDefinition;
}

export const makeLegacyServiceTypeFake = (options: MakeLegacyServiceTypeFakeOptions): ServiceTypeFake => {
  const base = options.base ?? "l337";
  const featureId = `${options.id}.test-plan`;
  const testFeature: ServiceFeatureDefinition = {
    id: featureId,
    priority: 100,
    declareEndpoints: (ctx) =>
      Effect.sync(
        () =>
          options.toServicePlan({
            name: ctx.serviceName,
            service: ctx.normalizedConfig,
            appRoot: ctx.appRoot,
            ...(ctx.appName === undefined ? {} : { appName: ctx.appName }),
            metadata: {
              resolvedAt: "2026-05-18T08:00:00Z",
              source: "@lando/core/test/service-type-fake",
              runtime: 4,
            },
          }).endpoints,
      ),
    apply: (ctx) =>
      Effect.sync(() => {
        const plan = options.toServicePlan({
          name: ctx.serviceName,
          service: ctx.normalizedConfig,
          appRoot: ctx.appRoot,
          ...(ctx.appName === undefined ? {} : { appName: ctx.appName }),
          metadata: {
            resolvedAt: "2026-05-18T08:00:00Z",
            source: "@lando/core/test/service-type-fake",
            runtime: 4,
          },
        });

        for (const [key, value] of Object.entries(plan.environment)) ctx.addEnv(key, value);
        for (const mount of plan.mounts) {
          if (mount.type === "bind" && mount.role === "app") {
            ctx.setAppMount({
              source: mount.source,
              target: mount.target,
              readOnly: mount.readOnly,
              excludes: mount.excludes ?? [],
              includes: mount.includes ?? [],
            });
            continue;
          }
          if (mount.type === "volume") {
            ctx.addStorage({
              store: mount.store,
              target: mount.target,
              readOnly: mount.readOnly,
              ...(mount.subpath === undefined ? {} : { subpath: mount.subpath }),
            });
            continue;
          }
          if (mount.type === "bind") {
            ctx.addMount({
              type: "bind",
              source: mount.source,
              target: mount.target,
              readOnly: mount.readOnly,
              ...(mount.createHostPath === undefined ? {} : { createHostPath: mount.createHostPath }),
              ...(mount.excludes === undefined ? {} : { excludes: mount.excludes }),
              ...(mount.includes === undefined ? {} : { includes: mount.includes }),
            });
            continue;
          }
          ctx.addMount(mount);
        }
        for (const dependency of plan.dependsOn) ctx.addDependency(dependency);
        for (const alias of plan.hostAliases) ctx.addHostAlias(alias);
        if (plan.healthcheck !== undefined) ctx.setHealthcheck(plan.healthcheck);
        if (plan.certs !== undefined) ctx.setCerts(plan.certs);
        if (plan.entrypoint !== undefined) ctx.setEntrypoint(plan.entrypoint);
        if (plan.command !== undefined) ctx.setCommand(plan.command);
        if (plan.artifact !== undefined) ctx.setArtifact(plan.artifact);
        if (plan.user !== undefined) ctx.setUser(plan.user);
        if (plan.workingDirectory !== undefined) ctx.setWorkingDirectory(plan.workingDirectory);
        if (plan.documentRoot !== undefined) ctx.setDocumentRoot(plan.documentRoot);
        for (const [key, value] of Object.entries(plan.extensions)) ctx.addExtension(key, value);
      }),
  };

  return {
    id: options.id,
    name: options.name ?? options.id,
    base,
    schema: Schema.Unknown,
    resolve: (input: ServiceTypeInput): Effect.Effect<ServiceTypeResolution, never> =>
      Effect.succeed({
        base,
        normalizedConfig: options.normalizeConfig?.(input.service) ?? input.service,
        features: [{ id: featureId }],
      }),
    testFeature,
  };
};
