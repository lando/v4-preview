import type { EnvironmentDependencies } from "@lando/landofile/environment-dependencies";
import {
  freezeAppFeatureValue,
  selectAppFeatureServices,
  triggeredAppFeatureServices,
  writableAppFeatureServices,
} from "@lando/sdk/app-features";
import { type AppFeatureError, AppFeatureSelectorMatchedNothingError } from "@lando/sdk/errors";
import { expressionScopeMembers, parseExpressionEither } from "@lando/sdk/expressions";
import { validationIssuesFromSchemaIssue } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import type {
  ActivationPlan,
  AppFeatureSelectionInput,
  ComposeAppFeature,
  OrderedAppFeature,
} from "./app-feature-types.ts";

export const orderAppFeatures = (features: readonly ComposeAppFeature[]) =>
  features
    .map((feature, index) => ({ ...feature, index }))
    .sort((left, right) => left.definition.priority - right.definition.priority || left.index - right.index);

const expressionEnv = (): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );

export const snapshotAppFeatureEnv = (
  features: readonly ComposeAppFeature[],
  env: Readonly<Record<string, string>> = expressionEnv(),
): {
  readonly env: Readonly<Record<string, string>>;
  readonly bindings: Readonly<Record<string, string | null>>;
  readonly dependencies: EnvironmentDependencies;
} => {
  const snapshot = Object.freeze({ ...env });
  const names = new Set<string>();
  for (const feature of features) {
    for (const expression of [
      feature.definition.selectors?.fromConfig,
      feature.definition.mutates?.fromConfig,
    ]) {
      if (expression === undefined) continue;
      const parsed = parseExpressionEither(expression, { filePath: "<app-feature-selector>" });
      if (Result.isFailure(parsed))
        return { env: snapshot, bindings: snapshot, dependencies: { _tag: "Complete" } };
      const dependencies = expressionScopeMembers(parsed.success, "env");
      if (!dependencies.analyzable)
        return {
          env: snapshot,
          dependencies: { _tag: "Complete" },
          bindings: Object.fromEntries(
            Object.keys(snapshot)
              .sort()
              .map((name) => [name, snapshot[name] ?? null]),
          ),
        };
      for (const name of dependencies.members) names.add(name);
      for (const segment of parsed.success.segments)
        if (segment.kind === "ShellParamSegment") names.add(segment.name);
    }
  }
  const sortedNames = [...names].sort();
  return {
    env: snapshot,
    dependencies: { _tag: "Names", names: sortedNames },
    bindings: Object.fromEntries(sortedNames.map((name) => [name, snapshot[name] ?? null])),
  };
};

export const decodeAppFeatureConfig = (
  feature: ComposeAppFeature,
): Effect.Effect<Readonly<Record<string, unknown>>, AppFeatureError> => {
  const rawConfig = feature.config ?? {};
  if (feature.definition.schema === undefined) return Effect.succeed(freezeAppFeatureValue(rawConfig));
  const decoded = Schema.decodeUnknownResult(feature.definition.schema)(rawConfig, {
    onExcessProperty: "error",
  });
  if (Result.isSuccess(decoded)) {
    const value = decoded.success;
    return Effect.succeed(
      freezeAppFeatureValue(
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value))
          : rawConfig,
      ),
    );
  }
  const details = validationIssuesFromSchemaIssue(decoded.failure.issue)
    .map((issue) => issue.message)
    .join("; ");
  return Effect.fail(
    new AppFeatureSelectorMatchedNothingError({
      message: details.length > 0 ? `Invalid app feature config: ${details}` : "Invalid app feature config",
      feature: feature.definition.id,
      remediation: "Correct the app feature configuration so selectors and options are valid.",
    }),
  );
};

export const resolveAppFeatureActivation = Effect.fnUntraced(function* (
  feature: OrderedAppFeature,
  input: AppFeatureSelectionInput & { readonly env: Readonly<Record<string, string>> },
): Effect.fn.Return<ActivationPlan | undefined, AppFeatureError> {
  const triggeredByServices = triggeredAppFeatureServices(feature.definition.activatedBy, input.services);
  if (triggeredByServices.length === 0) return undefined;
  const subject = {
    featureId: feature.id,
    selectors: feature.definition.selectors,
    mutates: feature.definition.mutates,
    config: feature.config,
  };
  const selectedServices = yield* selectAppFeatureServices(subject, input);
  if (selectedServices.length === 0)
    return yield* Effect.fail(
      new AppFeatureSelectorMatchedNothingError({
        message: `App feature ${feature.definition.id} activated but selected no service`,
        feature: feature.definition.id,
        remediation: "Adjust the feature selectors so they match at least one service draft.",
      }),
    );
  const writableServices = yield* writableAppFeatureServices(subject, selectedServices, input);
  return { feature, triggeredByServices, selectedServices, writableServices };
});
