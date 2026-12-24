import { compiledValueError } from "@lando/landofile/compiled-sites";
import { mapFailures } from "@lando/sdk/command-result";
import type { ExpressionContext } from "@lando/sdk/expressions";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { type DeferredExpressionSites, materializeServiceScopeSites } from "./landofile-scopes.ts";
import { materializeServicePort } from "./service-port-scope.ts";
import type { ResolvedServiceSeed } from "./service-seed.ts";

export const resolveDerivedServiceConfig = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly config: ServiceConfig;
  readonly parent: Pick<ResolvedServiceSeed, "serviceType" | "service">;
  readonly sites: DeferredExpressionSites;
  readonly context: ExpressionContext;
  readonly file: string;
}) {
  const { name, config, sites, context, file, parent } = input;
  const pathPrefix = ["services", name];
  const materialized = yield* materializeServiceScopeSites({
    value: config,
    landofilePath: file,
    pathPrefix,
    deferredSites: sites,
    context,
  });
  const document = yield* Schema.decodeUnknownEffect(Schema.toType(ServiceConfig))(
    materialized.document,
  ).pipe(
    mapFailures((cause) =>
      compiledValueError(cause, {
        filePath: file,
        value: materialized.document,
        pendingSites: sites,
        pathPrefix,
      }),
    ),
  );
  // Use the same self-port admission and diagnostics as the launch command on the parent.
  return yield* materializeServicePort({
    service: document,
    portConfig: parent.service,
    serviceType: parent.serviceType,
    sites: materialized.pendingSites,
    context,
    pathPrefix,
    landofilePath: file,
  });
});
