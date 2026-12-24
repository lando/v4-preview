import { appFeatureServiceView } from "@lando/sdk/app-features";
import { ServiceFeatureError } from "@lando/sdk/errors";
import {
  type EndpointPlan,
  ServiceFeatureValidationResult,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import type { AppFeatureServiceView, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { sortRecord } from "./draft.ts";
import { decodeServiceEndpointDeclarations } from "./endpoint-declaration.ts";
import type { ComposeServiceInput } from "./feature.ts";

const decodeFeatureValidation = Schema.decodeUnknownResult(Schema.toType(ServiceFeatureValidationResult), {
  onExcessProperty: "error",
});

export interface PreparedServiceFeature {
  readonly id: string;
  readonly index: number;
  readonly definition: ServiceFeatureDefinition;
  readonly pluginId?: string;
  readonly originalRawConfig: Readonly<Record<string, unknown>>;
  readonly originalDecodedConfig?: Readonly<Record<string, unknown>>;
  readonly validation?: ServiceFeatureValidationResult;
}

export type ApplicationConfig =
  | { readonly _tag: "Original" }
  | { readonly _tag: "Materialized"; readonly config: Readonly<Record<string, unknown>> };

export interface PreparedServiceComposition {
  readonly facts: Omit<ComposeServiceInput, "features" | "base"> & {
    readonly base: Omit<ComposeServiceInput["base"], "defaultFeatures">;
  };
  readonly features: readonly PreparedServiceFeature[];
  readonly view: AppFeatureServiceView;
}

export const decodeServiceFeatureConfig = (
  feature: PreparedServiceFeature,
  rawConfig = feature.originalRawConfig,
): Effect.Effect<Readonly<Record<string, unknown>>, ServiceFeatureError> => {
  if (feature.definition.schema === undefined) return Effect.succeed(sortRecord(rawConfig));
  const decoded = Schema.decodeUnknownResult(feature.definition.schema)(rawConfig, {
    onExcessProperty: "error",
  });
  if (Result.isFailure(decoded)) {
    const details = validationIssuesFromSchemaIssue(decoded.failure.issue)
      .map((issue) => issue.message)
      .join("; ");
    return Effect.fail(
      new ServiceFeatureError({
        message: `Invalid service feature config: ${details}`,
        feature: feature.id,
        cause: decoded.failure,
        remediation: "Correct the service feature configuration in the Landofile, then re-run.",
      }),
    );
  }
  const value = decoded.success;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return Effect.fail(
      new ServiceFeatureError({
        message: "Service feature config must decode to an object",
        feature: feature.id,
        remediation: "Correct the service feature configuration in the Landofile, then re-run.",
      }),
    );
  return Effect.succeed(sortRecord(Object.fromEntries(Object.entries(value))));
};

export const prepareServiceComposition = (input: ComposeServiceInput): PreparedServiceComposition => {
  const { features, base, ...facts } = input;
  const { defaultFeatures, ...baseFacts } = base;
  const defaults = defaultFeatures.map((definition): ComposeServiceInput["features"][number] => ({
    id: definition.id,
    definition,
  }));
  const ordered = [...defaults, ...features]
    .map(
      (feature, index): PreparedServiceFeature => ({
        id: feature.id,
        definition: feature.definition,
        ...(feature.pluginId === undefined ? {} : { pluginId: feature.pluginId }),
        index,
        originalRawConfig: feature.config ?? {},
      }),
    )
    .sort((left, right) => left.definition.priority - right.definition.priority || left.index - right.index);
  return {
    facts: { ...facts, base: baseFacts },
    features: ordered,
    view: appFeatureServiceView({
      serviceName: String(base.name),
      serviceType: base.type,
      base: input.baseKind,
      primary: base.primary,
      featureIds: ordered.map((feature) => feature.id),
      normalizedConfig: input.normalizedConfig,
      resolutionMetadata: input.resolutionMetadata,
      connection: base.connection,
      framework: input.normalizedConfig.framework,
    }),
  };
};

export const declarePreparedServiceEndpoints = Effect.fnUntraced(function* (
  prepared: PreparedServiceComposition,
) {
  const endpoints: EndpointPlan[] = [];
  const features: PreparedServiceFeature[] = [];
  const errors: ServiceFeatureError[] = [];
  for (const feature of prepared.features) {
    const declare = feature.definition.declareEndpoints;
    const validate = feature.definition.validateEffective;
    if (declare === undefined && validate === undefined) {
      features.push(feature);
      continue;
    }
    const result = yield* Effect.gen(function* () {
      const config = yield* decodeServiceFeatureConfig(feature);
      const context = Object.freeze({
        serviceName: prepared.facts.base.name,
        serviceType: prepared.facts.base.type,
        base: prepared.facts.baseKind,
        primary: prepared.facts.base.primary,
        appName: prepared.facts.appName,
        appKind: prepared.facts.appKind,
        dataName: prepared.facts.dataName,
        appRoot: prepared.facts.appRoot,
        host: prepared.facts.host,
        normalizedConfig: prepared.facts.normalizedConfig,
        connection: prepared.facts.base.connection,
        config: Object.freeze(config),
      });
      let validation: ServiceFeatureValidationResult | undefined;
      if (validate !== undefined) {
        const result = decodeFeatureValidation(yield* validate(context));
        if (Result.isFailure(result)) {
          return yield* Effect.fail(
            new ServiceFeatureError({
              feature: feature.id,
              message: `Feature ${feature.id} returned an invalid effective validation result.`,
              remediation:
                "Return ServiceFeatureValidationResult with handledServiceFields and optional warnings; report errors through ServiceFeatureError.issues.",
            }),
          );
        }
        validation = result.success;
      }
      const contribution =
        declare === undefined
          ? []
          : yield* decodeServiceEndpointDeclarations(yield* declare(context), {
              feature: feature.id,
              pluginId: feature.pluginId ?? "unregistered",
              service: context.serviceName,
            });
      return {
        feature: {
          ...feature,
          originalDecodedConfig: config,
          ...(validation === undefined ? {} : { validation }),
        },
        contribution,
      };
    }).pipe(Effect.result);
    if (Result.isFailure(result)) {
      errors.push(result.failure);
      features.push(feature);
    } else {
      features.push(result.success.feature);
      endpoints.push(...result.success.contribution);
    }
  }
  return { prepared: { ...prepared, features }, contributions: endpoints, errors };
});

export const applicationFeatureConfig = (feature: PreparedServiceFeature, application: ApplicationConfig) => {
  switch (application._tag) {
    case "Original":
      return feature.originalDecodedConfig === undefined
        ? decodeServiceFeatureConfig(feature)
        : Effect.succeed(feature.originalDecodedConfig);
    case "Materialized":
      return decodeServiceFeatureConfig(feature, application.config);
    default:
      return application satisfies never;
  }
};
