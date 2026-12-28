import { ServiceConfig } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

/** The warnings a service type's own feature reports for an authored config, as lint collects them. */
export const serviceWarnings = (
  serviceType: ServiceType,
  feature: ServiceFeatureDefinition,
  authored: Readonly<Record<string, unknown>>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const appRoot = "/srv/apps/warnings";
      const resolution = yield* serviceType.resolve({
        appName: "myapp",
        name: "web",
        service: Schema.decodeUnknownSync(ServiceConfig)(authored),
        appRoot,
        metadata: { resolvedAt: "2026-12-22T00:00:00Z", source: "service-warnings", runtime: 4 },
      });
      const { validateEffective } = feature;
      if (validateEffective === undefined) throw new Error(`${feature.id} has no effective validation`);
      const result = yield* validateEffective({
        appName: "myapp",
        serviceName: "web",
        serviceType: serviceType.id,
        base: resolution.base,
        primary: true,
        appRoot,
        normalizedConfig: resolution.normalizedConfig,
        config: resolution.features.find((ref) => ref.id === feature.id)?.config ?? {},
      });
      return result.warnings ?? [];
    }),
  );
