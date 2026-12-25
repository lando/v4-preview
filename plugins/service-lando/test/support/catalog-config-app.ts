import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { composeServicePlan, serviceVolumeStores } from "./compose-harness.ts";

/**
 * Builds the one-service app plan the file-backed catalog config tests start.
 *
 * The app name is pinned to the slug rather than derived from the temporary
 * app root, so the database name and the store identity a test asserts against
 * stay readable and stable across runs.
 */
export const composeCatalogConfigPlan = (args: {
  readonly serviceType: ServiceType;
  readonly slug: string;
  /** The data name a renamed folder keeps; defaults to the slug. */
  readonly dataName?: string;
  readonly serviceName: string;
  readonly appRoot: string;
  readonly service: Record<string, unknown>;
  readonly source: string;
}): Effect.Effect<AppPlan> =>
  Effect.promise(async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: args.slug,
      services: { [args.serviceName]: args.service },
    });
    const service = landofile.services?.[ServiceName.make(args.serviceName)];
    if (service === undefined) throw new Error(`service ${args.serviceName} is missing from the landofile`);

    const servicePlan = await composeServicePlan({
      serviceType: args.serviceType,
      service,
      appRoot: args.appRoot,
      appName: args.slug,
      ...(args.dataName === undefined ? {} : { dataName: args.dataName }),
      serviceName: args.serviceName,
      metadata: { resolvedAt: "2026-05-28T00:00:00Z", source: args.source, runtime: 4 },
    });

    return {
      events: {},
      valueModel: 1 as const,
      id: AppId.make(args.slug),
      name: args.slug,
      slug: args.slug,
      root: AbsolutePath.make(args.appRoot),
      provider: ProviderId.make("lando"),
      services: { [servicePlan.name]: servicePlan },
      routes: [],
      stores: serviceVolumeStores(servicePlan),
      fileSync: [],
      metadata: servicePlan.metadata,
      extensions: {},
    };
  });
