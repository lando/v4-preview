/**
 * Shared app-feature decisions: which resolved services activate a feature,
 * which of them its selectors choose, which of those its `mutates`
 * declaration lets it write, and whether two features wrote conflicting
 * values to one draft field. Planning and `runAppFeatureContract` both call
 * these functions, so a contract pass cannot drift from a real plan.
 *
 * Everything here is pure. Callers supply the selector environment snapshot and
 * the feature configuration; no function reads the host environment.
 */
import { Cause, Effect, Result } from "effect";

import { canonicalJson } from "../digest/index.ts";
import {
  AppFeatureCloneError,
  type AppFeatureError,
  AppFeatureMutationConflictError,
  AppFeatureSelectorMatchedNothingError,
  AppFeatureUndeclaredMutationError,
} from "../errors/index.ts";
import {
  type ExpressionContext,
  evaluateTemplateEither,
  parseExpressionEither,
} from "../expressions/index.ts";
import type {
  AppFeatureActivation,
  AppFeatureSelectors,
  AppFeatureServiceView,
} from "../services/app-features.ts";
import { freezeAppFeatureValue } from "./freeze.ts";

export { freezeAppFeatureValue } from "./freeze.ts";

/** Project a resolved service onto a copied, deep-frozen view of the facts an app feature may inspect. */
export const appFeatureServiceView = (service: AppFeatureServiceView): AppFeatureServiceView =>
  Object.freeze({
    serviceName: service.serviceName,
    serviceType: service.serviceType,
    base: service.base,
    framework: service.framework,
    primary: service.primary,
    featureIds: freezeAppFeatureValue(service.featureIds),
    normalizedConfig: freezeAppFeatureValue(service.normalizedConfig),
    resolutionMetadata: freezeAppFeatureValue(service.resolutionMetadata),
    connection: freezeAppFeatureValue(service.connection),
  });

/**
 * Resolved service names whose immutable facts satisfy the feature's activation
 * gate, in service order. An absent gate matches every service.
 */
export const triggeredAppFeatureServices = (
  activation: AppFeatureActivation | undefined,
  services: ReadonlyArray<AppFeatureServiceView>,
): readonly string[] => {
  const match = activation?.services;
  return services
    .filter(
      (service) =>
        (match?.type === undefined || service.serviceType === match.type) &&
        (match?.hasFeature === undefined || service.featureIds.includes(match.hasFeature)),
    )
    .map((service) => service.serviceName);
};

/**
 * The subset of a feature definition selection reads: its id (for selector
 * failures), its `selectors` (the services it may read), its `mutates`
 * declaration (the subset it may write), and its configuration (`vars`
 * scope for a `fromConfig` clause). One subject feeds both resolvers.
 */
export interface AppFeatureSubject {
  readonly featureId: string;
  readonly selectors?: AppFeatureSelectors | undefined;
  readonly mutates?: AppFeatureSelectors | undefined;
  readonly config?: Readonly<Record<string, unknown>> | undefined;
}

/** A caller-supplied `fromConfig` evaluator, replacing the built-in expression engine. */
export interface AppFeatureFromConfigContext {
  readonly appName?: string | undefined;
  readonly appRoot: string;
  readonly services: ReadonlyArray<AppFeatureServiceView>;
}

export type AppFeatureFromConfigResolver = (
  expression: string,
  context: AppFeatureFromConfigContext,
) => Effect.Effect<readonly string[], AppFeatureError>;

/** Facts selector evaluation reads; the environment snapshot is caller-owned. */
export interface AppFeatureSelectionInput {
  readonly appName?: string | undefined;
  readonly appRoot: string;
  readonly services: ReadonlyArray<AppFeatureServiceView>;
  readonly env: Readonly<Record<string, string>>;
  readonly resolveFromConfig?: AppFeatureFromConfigResolver | undefined;
}

const fromConfigServices = Effect.fnUntraced(function* (
  subject: AppFeatureSubject,
  input: AppFeatureSelectionInput,
  expression: string,
): Effect.fn.Return<readonly string[], AppFeatureError> {
  if (input.resolveFromConfig !== undefined)
    return yield* input.resolveFromConfig(expression, {
      appName: input.appName,
      appRoot: input.appRoot,
      services: Object.freeze(input.services.map(appFeatureServiceView)),
    });
  const parsed = parseExpressionEither(expression, { filePath: "<app-feature-selector>" });
  if (Result.isFailure(parsed))
    return yield* Effect.fail(
      new AppFeatureSelectorMatchedNothingError({
        message: `fromConfig selector failed to parse: ${expression}`,
        feature: subject.featureId,
        remediation: "Fix the fromConfig expression so it resolves to a list of service names.",
      }),
    );
  const context: ExpressionContext = {
    app: { name: input.appName, root: input.appRoot },
    env: input.env,
    services: Object.fromEntries(
      input.services.map((service) => [service.serviceName, { config: service.normalizedConfig }]),
    ),
    vars: subject.config ?? {},
  };
  const evaluated = evaluateTemplateEither(parsed.success, context);
  if (Result.isFailure(evaluated))
    return yield* Effect.fail(
      new AppFeatureSelectorMatchedNothingError({
        message: `fromConfig selector failed to evaluate: ${expression}`,
        feature: subject.featureId,
        remediation: "Ensure the referenced service config yields a list of service names.",
      }),
    );
  const value = evaluated.success;
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string"))
    return yield* Effect.fail(
      new AppFeatureSelectorMatchedNothingError({
        message: `fromConfig selector must yield a string[] of service names: ${expression}`,
        feature: subject.featureId,
        remediation: "Return a list of service names from the fromConfig expression.",
      }),
    );
  return value;
});

/**
 * Resolved service names the feature's selectors choose, in service order.
 * Clauses union: a service matching any of `types`, `framework`, `hasFeature`,
 * `names`, or the `fromConfig` result is selected. An absent selector matches
 * every service. `fromConfig` reads only the supplied environment snapshot and
 * feature configuration; unknown names it yields are ignored.
 */
export const selectAppFeatureServices = Effect.fnUntraced(function* (
  subject: AppFeatureSubject,
  input: AppFeatureSelectionInput,
): Effect.fn.Return<readonly string[], AppFeatureError> {
  const selectors = subject.selectors;
  if (selectors === undefined) return input.services.map((service) => service.serviceName);
  const matched = new Set<string>();
  for (const service of input.services) {
    if (selectors.types?.includes(service.serviceType)) matched.add(service.serviceName);
    else if (service.framework !== undefined && selectors.framework?.includes(service.framework))
      matched.add(service.serviceName);
    else if (selectors.hasFeature?.some((id) => service.featureIds.includes(id)))
      matched.add(service.serviceName);
    else if (selectors.names?.includes(service.serviceName)) matched.add(service.serviceName);
  }
  if (selectors.fromConfig !== undefined) {
    const names = yield* fromConfigServices(subject, input, selectors.fromConfig);
    const known = new Set(input.services.map((service) => service.serviceName));
    for (const name of names) if (known.has(name)) matched.add(name);
  }
  return input.services.map((service) => service.serviceName).filter((name) => matched.has(name));
});

/**
 * Resolved service names the feature's `mutates` declaration lets `apply`
 * write, in service order: the declaration resolved with the same clauses as
 * `selectors`, required to stay inside the selected set. An absent
 * declaration covers every selected service; a declaration matching nothing
 * covers none, so a read-only pass is expressible. Matching a service the
 * selectors did not select is a typed selector error, as declaring an
 * endpoint for an unselected service is: the feature could never reach that
 * draft, so the declaration misstates its write set.
 */
export const writableAppFeatureServices = Effect.fnUntraced(function* (
  subject: AppFeatureSubject,
  selectedNames: readonly string[],
  input: AppFeatureSelectionInput,
): Effect.fn.Return<readonly string[], AppFeatureError> {
  if (subject.mutates === undefined) return selectedNames;
  const matched = yield* selectAppFeatureServices(
    { featureId: subject.featureId, selectors: subject.mutates, config: subject.config },
    input,
  );
  const selected = new Set(selectedNames);
  const unselected = matched.filter((name) => !selected.has(name));
  if (unselected.length > 0)
    return yield* Effect.fail(
      new AppFeatureSelectorMatchedNothingError({
        message: `App feature ${subject.featureId} declares mutates matching unselected service(s): ${unselected.join(", ")}`,
        feature: subject.featureId,
        remediation:
          "Widen the feature selectors to select every service its mutates declaration matches, or narrow mutates to the selected services it writes.",
      }),
    );
  return matched;
});

/** The refusal a write to a selected-but-undeclared service raises, in planning and the contract kit alike. */
export const appFeatureUndeclaredMutationError = (
  featureId: string,
  serviceName: string,
): AppFeatureUndeclaredMutationError =>
  new AppFeatureUndeclaredMutationError({
    message: `App feature ${featureId} wrote to service ${serviceName}, which its mutates declaration does not cover`,
    feature: featureId,
    service: serviceName,
    remediation: `Declare the services ${featureId} writes in its mutates selectors, or stop writing to ${serviceName}.`,
  });

/** A typed refusal a mutator or clone request raises from inside `apply`. */
export type AppFeatureMutatorRefusal =
  | AppFeatureMutationConflictError
  | AppFeatureUndeclaredMutationError
  | AppFeatureCloneError;

/**
 * The mutator refusal an `apply` cause carries, if any. Mutators throw their
 * refusals synchronously, so they surface as defects; a feature may also
 * catch one and return it as a typed failure. Planning and the contract kit
 * both extract through here so neither shape is mistaken for a generic
 * failure. A refusal `apply` catches and swallows never reaches a cause:
 * callers record it when it is raised and check after `apply` returns.
 */
export const appFeatureMutatorRefusal = (
  cause: Cause.Cause<AppFeatureError>,
): AppFeatureMutatorRefusal | undefined => {
  const isRefusal = (value: unknown): value is AppFeatureMutatorRefusal =>
    value instanceof AppFeatureMutationConflictError ||
    value instanceof AppFeatureUndeclaredMutationError ||
    value instanceof AppFeatureCloneError;
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some" && isRefusal(failure.value)) return failure.value;
  const defect = Result.getSuccess(Cause.findDefect(cause));
  if (defect._tag === "Some" && isRefusal(defect.value)) return defect.value;
  return undefined;
};

/** One feature's write to a draft field, keyed within the write when the field is a map. */
export interface AppFeatureMutationWrite {
  readonly feature: string;
  readonly serviceName: string;
  readonly field: string;
  readonly key?: string | undefined;
  readonly value: unknown;
}

const sameMutationValue = (recorded: unknown, incoming: unknown): boolean =>
  recorded === undefined || incoming === undefined
    ? recorded === incoming
    : canonicalJson(recorded) === canonicalJson(incoming);

const mutationKey = (write: AppFeatureMutationWrite): string =>
  `${write.serviceName}\u0000${write.field}${write.key === undefined ? "" : `\u0000${write.key}`}`;

/**
 * The conflict ledger shared by planning and the contract kit. A repeated write
 * to the same target agrees by canonical JSON equality, whether the target is a
 * whole field or a keyed entry (an environment name).
 */
export interface AppFeatureMutationLedger {
  /** The conflict `write` raises against the recorded value, if any, without recording it. */
  readonly conflict: (write: AppFeatureMutationWrite) => AppFeatureMutationConflictError | undefined;
  /** Record `write`; a compatible repeat is idempotent and a divergent one raises its conflict. */
  readonly record: (write: AppFeatureMutationWrite) => void;
}

export const makeAppFeatureMutationLedger = (): AppFeatureMutationLedger => {
  const recorded = new Map<string, unknown>();
  const conflict = (write: AppFeatureMutationWrite): AppFeatureMutationConflictError | undefined => {
    const key = mutationKey(write);
    if (!recorded.has(key)) return undefined;
    const existing = recorded.get(key);
    const agrees = sameMutationValue(existing, write.value);
    if (agrees) return undefined;
    return new AppFeatureMutationConflictError({
      message: `App feature ${write.feature} wrote a conflicting ${write.field} value for service ${write.serviceName}`,
      feature: write.feature,
      service: write.serviceName,
      field: write.key === undefined ? write.field : `${write.field}.${write.key}`,
      existing,
      incoming: write.value,
      remediation: "Resolve the conflicting app-feature mutations so they agree on the value.",
    });
  };
  return {
    conflict,
    record: (write) => {
      const raised = conflict(write);
      if (raised !== undefined) throw raised;
      recorded.set(mutationKey(write), write.value);
    },
  };
};
