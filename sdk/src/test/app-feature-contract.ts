import { Cause, Effect, Exit, Result } from "effect";

import {
  type AppFeatureMutatorRefusal,
  type AppFeatureSelectionInput,
  type AppFeatureSubject,
  appFeatureMutatorRefusal,
  selectAppFeatureServices,
  triggeredAppFeatureServices,
  writableAppFeatureServices,
} from "../app-features/index.ts";
import { canonicalJson } from "../digest/index.ts";
import {
  AppFeatureCloneError,
  AppFeatureMutationConflictError,
  AppFeatureUndeclaredMutationError,
  ServiceFeatureError,
} from "../errors/index.ts";
import { ContractFailure, isNonEmptyString } from "./_shared.ts";
import {
  type AppFeatureContractHarness,
  type AppFeatureContractRejection,
  appFeatureServiceViews,
  makeRecordingAppFeatureContext,
} from "./app-feature-harness.ts";
import { appEndpointDeclarations } from "./endpoint-declaration-contract.ts";

export type {
  AppFeatureContractHarness,
  AppFeatureContractOutcome,
  AppFeatureContractRejection,
  AppFeatureContractService,
} from "./app-feature-harness.ts";

const appFeatureFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `AppFeature contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireAppFeature = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(appFeatureFailure(assertion, details));

const selectionInput = (
  input: AppFeatureContractHarness,
  services: AppFeatureSelectionInput["services"],
  env: AppFeatureContractHarness["env"],
): AppFeatureSelectionInput => ({
  appName: input.appName ?? "myapp",
  appRoot: input.appRoot ?? "/srv/apps/myapp",
  services,
  env: env ?? {},
});

const featureSubject = (
  input: AppFeatureContractHarness,
  config: AppFeatureContractHarness["config"],
): AppFeatureSubject => ({
  featureId: input.feature.id,
  selectors: input.feature.selectors,
  mutates: input.feature.mutates,
  config,
});

/** The contract assertion a mutator refusal fails, by refusal kind. */
const refusalFailure = (refusal: AppFeatureMutatorRefusal): ContractFailure => {
  if (refusal instanceof AppFeatureUndeclaredMutationError)
    return appFeatureFailure(
      "app feature writes only services its mutates declaration covers",
      refusal.message,
    );
  if (refusal instanceof AppFeatureCloneError)
    return appFeatureFailure("app feature clones only selected services", refusal.message);
  if (refusal instanceof AppFeatureMutationConflictError)
    return appFeatureFailure("app feature mutations are idempotent (no divergent writes)", refusal.message);
  return refusal satisfies never;
};

const verifyRejectedCase = Effect.fnUntraced(function* (
  input: AppFeatureContractHarness,
  rejected: AppFeatureContractRejection,
): Effect.fn.Return<void, ContractFailure> {
  const rejectedServices = appFeatureServiceViews(rejected.services);
  const rejectedConfig = rejected.config ?? input.config;
  const rejectedSubject = featureSubject(input, rejectedConfig);
  const rejectedInput = selectionInput(input, rejectedServices, rejected.env ?? input.env);
  const rejectedSelection = yield* Effect.result(selectAppFeatureServices(rejectedSubject, rejectedInput));
  if (Result.isFailure(rejectedSelection)) {
    return yield* Effect.fail(
      appFeatureFailure(`rejected case "${rejected.label}" selects services`, rejectedSelection.failure),
    );
  }
  const rejectedWritable = yield* Effect.result(
    writableAppFeatureServices(rejectedSubject, rejectedSelection.success, rejectedInput),
  );
  if (Result.isFailure(rejectedWritable)) {
    return yield* Effect.fail(
      appFeatureFailure(
        `rejected case "${rejected.label}" mutates only selected services`,
        rejectedWritable.failure,
      ),
    );
  }
  const rejectedContext = makeRecordingAppFeatureContext({
    harness: {
      ...input,
      services: rejected.services,
      ...(rejectedConfig === undefined ? {} : { config: rejectedConfig }),
    },
    services: rejectedServices,
    selectedNames: rejectedSelection.success,
    writableNames: rejectedWritable.success,
  });
  const rejectedExit = yield* Effect.exit(input.feature.apply(rejectedContext.context));
  if (Exit.isSuccess(rejectedExit)) {
    return yield* Effect.fail(
      appFeatureFailure(`rejected case "${rejected.label}" fails apply`, { label: rejected.label }),
    );
  }
  const failure = Cause.findErrorOption(rejectedExit.cause);
  const error = failure._tag === "Some" ? failure.value : undefined;
  yield* requireAppFeature(
    error instanceof ServiceFeatureError,
    `rejected case "${rejected.label}" fails with ServiceFeatureError`,
    error,
  );
  if (!(error instanceof ServiceFeatureError)) return;
  const projectedPaths =
    error.issues && error.issues.length > 0
      ? error.issues.map((issue) =>
          error.service === undefined || (issue.path[0] === "services" && issue.path[1] === error.service)
            ? issue.path
            : ["services", error.service, ...issue.path],
        )
      : error.service === undefined
        ? []
        : [["services", error.service]];
  yield* requireAppFeature(
    projectedPaths.some((path) => path.length > 0),
    `rejected case "${rejected.label}" attributes its failure to an authored service or field`,
    { service: error.service, issues: error.issues },
  );
  if (rejected.expectedPath !== undefined) {
    const expected = canonicalJson(rejected.expectedPath);
    yield* requireAppFeature(
      projectedPaths.some((path) => canonicalJson(path) === expected),
      `rejected case "${rejected.label}" reports expected authored path`,
      { expected: rejected.expectedPath, actual: projectedPaths },
    );
  }
});

/**
 * Run the app-feature contract: a feature exposes a stable id/priority/apply
 * hook; its selectors choose resolved service drafts through the same shared
 * implementation planning uses; `apply` writes only drafts its `mutates`
 * declaration covers and mutates each such draft
 * idempotently (a divergent write is a conflict), never inspects provider
 * capabilities, and surfaces its `requires.globalServices` declarations.
 * `outcome` states what the seeded services must make the feature do.
 */
export const runAppFeatureContract = Effect.fnUntraced(function* (
  input: AppFeatureContractHarness,
): Effect.fn.Return<void, ContractFailure> {
  const feature = input.feature;

  yield* requireAppFeature(isNonEmptyString(feature.id), "app feature exposes a non-empty id", feature.id);
  yield* requireAppFeature(
    Number.isFinite(feature.priority),
    "app feature exposes a finite priority",
    feature.priority,
  );
  yield* requireAppFeature(
    typeof feature.apply === "function",
    "app feature apply is callable",
    typeof feature.apply,
  );
  const globalServices = feature.requires?.globalServices ?? [];
  yield* requireAppFeature(
    globalServices.every(isNonEmptyString),
    "app feature requires.globalServices entries are non-empty ids",
    globalServices,
  );

  const outcome = input.outcome ?? "contributes";
  const services = appFeatureServiceViews(input.services);
  const activatedServices = triggeredAppFeatureServices(feature.activatedBy, services);

  if (outcome === "inactive") {
    yield* requireAppFeature(
      activatedServices.length === 0,
      "app feature activation matches no seeded service",
      { activatedBy: feature.activatedBy, activatedServices },
    );
    // Planning never selects, declares, or applies an inactive feature, so its hooks are not needed.
    return;
  }

  yield* requireAppFeature(
    activatedServices.length > 0,
    "app feature activation matches at least one seeded service",
    { activatedBy: feature.activatedBy },
  );

  const subject = featureSubject(input, input.config);
  const selectionFacts = selectionInput(input, services, input.env);
  const selection = yield* Effect.result(selectAppFeatureServices(subject, selectionFacts));
  if (Result.isFailure(selection))
    return yield* Effect.fail(
      appFeatureFailure("app feature selectors evaluate to service names", {
        message: selection.failure.message,
        remediation: selection.failure.remediation,
      }),
    );

  yield* requireAppFeature(
    selection.success.length > 0,
    "app feature selectors match at least one service draft",
    { selectors: feature.selectors },
  );

  const selectedNames = selection.success;
  const writable = yield* Effect.result(writableAppFeatureServices(subject, selectedNames, selectionFacts));
  if (Result.isFailure(writable))
    return yield* Effect.fail(
      appFeatureFailure("app feature mutates only selected services", {
        message: writable.failure.message,
        remediation: writable.failure.remediation,
      }),
    );
  const writableNames = writable.success;
  const recording = (): ReturnType<typeof makeRecordingAppFeatureContext> =>
    makeRecordingAppFeatureContext({ harness: input, services, selectedNames, writableNames });

  const first = recording();
  const declarations = yield* appEndpointDeclarations(feature, first.context);

  const applyExit = yield* Effect.exit(feature.apply(first.context));
  // A refusal apply caught and swallowed still fails the contract, as it
  // fails planning; one it let escape arrives as a defect or typed failure.
  const recordedRefusal = first.firstRefusal();
  if (recordedRefusal !== undefined) return yield* Effect.fail(refusalFailure(recordedRefusal));
  if (Exit.isFailure(applyExit)) {
    const refusal = appFeatureMutatorRefusal(applyExit.cause);
    if (refusal !== undefined) return yield* Effect.fail(refusalFailure(refusal));
    return yield* Effect.fail(appFeatureFailure("app feature apply succeeds", Cause.pretty(applyExit.cause)));
  }

  yield* requireAppFeature(
    first.forbiddenReads.size === 0,
    "app feature does not inspect provider capabilities",
    Array.from(first.forbiddenReads),
  );

  yield* requireAppFeature(
    first.conflicts.length === 0,
    "app feature mutations are idempotent (no divergent writes)",
    first.conflicts,
  );

  const selectedForClone = new Set(selectedNames);
  const unselectedClone = first.clones.find((request) => !selectedForClone.has(request.from));
  yield* requireAppFeature(
    unselectedClone === undefined,
    "app feature clones only selected services",
    unselectedClone,
  );

  const replay = recording();
  const replayExit = yield* Effect.exit(feature.apply(replay.context));
  yield* requireAppFeature(
    Exit.isSuccess(replayExit),
    "app feature apply is replay-safe",
    Exit.isFailure(replayExit) ? Cause.pretty(replayExit.cause) : undefined,
  );
  const replayRefusal = replay.firstRefusal();
  if (replayRefusal !== undefined && !(replayRefusal instanceof AppFeatureMutationConflictError))
    return yield* Effect.fail(refusalFailure(replayRefusal));
  yield* requireAppFeature(
    replay.conflicts.length === 0,
    "app feature mutations are idempotent (no divergent writes)",
    replay.conflicts,
  );
  yield* requireAppFeature(
    canonicalJson(first.clones) === canonicalJson(replay.clones),
    "app feature clone requests are replay-safe",
    { first: first.clones, second: replay.clones },
  );
  yield* requireAppFeature(
    canonicalJson(first.log) === canonicalJson(replay.log),
    "app feature service mutations are replay-safe",
    { first: first.log, second: replay.log },
  );

  // Declarations are proven deterministic and replay matches the first pass, so the first pass
  // stands for both.
  const contributes =
    Object.values(declarations).some((endpoints) => endpoints.length > 0) ||
    first.log.length > 0 ||
    first.clones.length > 0;

  switch (outcome) {
    case "contributes":
      yield* requireAppFeature(
        contributes,
        "app feature mutates at least one selected service draft, queues a clone, or declares an endpoint",
        { selectedNames, clones: first.clones },
      );
      break;
    case "active-no-op":
      yield* requireAppFeature(!contributes, "active no-op feature makes no contributions", {
        selectedNames,
        declarations,
        mutations: first.log,
        clones: first.clones,
      });
      break;
    default:
      outcome satisfies never;
  }

  input.onRecordedClones?.(first.clones);

  for (const rejected of input.rejectedCases ?? []) {
    yield* verifyRejectedCase(input, rejected);
  }
});
