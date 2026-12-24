import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { attributeLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { mapFailures } from "@lando/sdk/command-result";
import type { HostApprovalRequiredError, LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ConfigLintViolation,
  type LoadScopedLandofile,
  effectiveReadiness,
} from "@lando/sdk/schema";
import { ConfigService, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import {
  type DecideProjectApproval,
  ProjectApprovalRootPin,
  confirmProjectHostApproval,
  requireProjectApproval,
  verifyNativeProjectRootPin,
} from "./authorize.ts";
import {
  type Exposure,
  type ExposureInput,
  collectBindExposures,
  collectConfigurationExposures,
  collectSecretFileExposures,
  effectiveComposeSecurity,
  exposureGrant,
  projectInventory,
  refused,
} from "./exposure-facts.ts";
import { managedGlobalRootPin } from "./global-defaults.ts";
import { type ApprovedOutsidePath, describeOutsideFile } from "./outside-files.ts";
import { rememberReviewedSecretFiles } from "./reviewed-secret-files.ts";
import { ScratchForkApproval, forkRefusal, forkSourceFile } from "./scratch-fork.ts";
import { PendingProjectApprovals, makeHostApprovalStore } from "./store.ts";

export { rememberScratchInfrastructureMounts } from "./scratch-infrastructure.ts";
export { enrollTemplateProjectExposures, prepareTemplateProjectExposures } from "./template-exposure.ts";

type PlanExposureApproval = (
  input: ExposureInput,
) => Effect.Effect<void, HostApprovalRequiredError | LandofileValidationError>;

export const requireProjectExposure = Context.Reference<PlanExposureApproval | undefined>(
  "@lando/engine/requireProjectExposure",
  { defaultValue: () => undefined },
);

const approveExposures = Effect.fnUntraced(function* (
  stateStore: StateStoreShape | undefined,
  input: ExposureInput,
  explicitRoot?: string,
  decide: DecideProjectApproval = confirmProjectHostApproval,
) {
  const appRoot = input.landofile.context.appRoot;
  const { fork } = input;
  const file = provenanceOf(input.landofile)?.landofilePath ?? join(appRoot, ".lando.yml");
  const root = yield* Effect.tryPromise({
    try: () => realpath(appRoot),
    catch: () => refused(appRoot, [{ kind: "project-root", file, path: [] }]),
  });
  const planRoot = input.plan?.root;
  const globalPin = managedGlobalRootPin(input.landofile);
  const scratchOwner = input.scratchOwner?.id === input.plan?.id ? input.scratchOwner : undefined;
  const bindRoot = yield* Effect.tryPromise({
    try: async () => {
      if (planRoot === undefined) return root;
      if (scratchOwner === undefined) return realpath(planRoot);
      const project = await verifyNativeProjectRootPin(scratchOwner.project, appRoot);
      if (project.root !== root) throw new Error("Project root changed");
      return (await verifyNativeProjectRootPin(scratchOwner.owner, planRoot)).root;
    },
    catch: () => refused(root, [{ kind: "project-root", file, path: [] }]),
  });
  const verifyRoot = Effect.tryPromise({
    try: async () => {
      if ((await realpath(appRoot)) !== root) throw new Error("Project root changed");
      if (globalPin !== undefined) await verifyNativeProjectRootPin(globalPin, appRoot);
      for (const pinned of [fork?.source, fork?.managed])
        if (pinned !== undefined) await verifyNativeProjectRootPin(pinned.pin, pinned.root);
      if (planRoot === undefined) return;
      if (scratchOwner !== undefined) {
        await verifyNativeProjectRootPin(scratchOwner.owner, planRoot);
        await verifyNativeProjectRootPin(scratchOwner.project, appRoot);
      } else if ((await realpath(planRoot)) !== root) {
        throw new Error("Plan root does not match the project");
      }
    },
    catch: () => refused(root, [{ kind: "project-root", file, path: [] }]),
  });
  if (globalPin !== undefined || fork !== undefined) yield* verifyRoot;
  // An app needs no approval for its own files, so its fork needs none for them either.
  const roots = [...new Set([bindRoot, root, ...(fork === undefined ? [] : [fork.source.root])])];
  const secretFiles =
    input.agent === undefined ? yield* collectSecretFileExposures(input, roots, file) : undefined;
  const items = [
    ...collectConfigurationExposures(input, file),
    ...(input.agent === undefined ? yield* collectBindExposures(input, roots, file) : []),
    ...(secretFiles?.exposures ?? []),
  ];
  const rememberSecretFiles = () => {
    if (input.plan !== undefined && secretFiles !== undefined)
      rememberReviewedSecretFiles(input.plan, secretFiles.paths);
  };
  const [first, ...remaining] = items;
  if (first === undefined) {
    rememberSecretFiles();
    return { files: [], outsideFiles: [] };
  }
  yield* verifyRoot;
  const location = ({ kind, file, path, detail }: Exposure) => ({
    kind,
    file: fork === undefined ? file : forkSourceFile(fork, file),
    path,
    ...(detail === undefined ? {} : { detail }),
  });
  const locations = [location(first), ...remaining.map(location)] as const;
  if (stateStore === undefined || items.some(({ unresolved }) => unresolved === true))
    return yield* refused(root, locations);
  const store = yield* makeHostApprovalStore(stateStore).pipe(
    mapFailures(() => refused(root, [{ kind: "approval-store", file, path: [] }])),
  );
  const approvalRoot = fork?.source.root ?? root;
  const rootPin = fork?.source.pin ?? globalPin;
  const exposureRecord = (item: Exposure) => exposureGrant(approvalRoot, input, item);
  const [firstUnapproved, ...otherUnapproved] = yield* Effect.filter(items, (item) =>
    store.has(exposureRecord(item)).pipe(
      Effect.map((approved) => !approved),
      mapFailures(() => refused(root, locations)),
    ),
  );
  const reviewLocations =
    firstUnapproved === undefined
      ? locations
      : ([location(firstUnapproved), ...otherUnapproved.map(location)] as const);
  let answer: boolean | undefined;
  const decision: DecideProjectApproval =
    explicitRoot === approvalRoot || input.explicit === true
      ? () => Effect.succeed(true)
      : () =>
          Effect.gen(function* () {
            answer ??= yield* decide({ appRoot: approvalRoot, items: reviewLocations });
            return answer;
          });
  for (const item of items) {
    const { kind, file: sourceFile, path, verifyUnchanged } = item;
    const approval = requireProjectApproval(
      store,
      {
        ...exposureRecord(item),
        items: reviewLocations,
        verifyUnchanged: verifyRoot.pipe(Effect.andThen(verifyUnchanged ?? Effect.void)),
      },
      decision,
    );
    yield* (
      rootPin === undefined ? approval : approval.pipe(Effect.provideService(ProjectApprovalRootPin, rootPin))
    ).pipe(
      mapFailures((error) =>
        error._tag === "HostApprovalRequiredError"
          ? error
          : refused(root, [{ kind, file: sourceFile, path }]),
      ),
    );
  }
  rememberSecretFiles();
  return {
    files: [...new Set(items.map((item) => item.file))],
    outsideFiles: items.flatMap(({ file, path, outside }): ApprovedOutsidePath[] =>
      outside === undefined
        ? []
        : [
            {
              setting: { file, path },
              path: outside.path,
              leadsTo: { kind: "path", target: outside.target },
            },
          ],
    ),
  };
});

const approvePlan = (...request: Parameters<typeof approveExposures>) => {
  const { fork } = request[1];
  const approval = approveExposures(...request);
  return fork === undefined
    ? approval
    : approval.pipe(
        Effect.provideService(ScratchForkApproval, fork),
        mapFailures((error) =>
          error._tag === "HostApprovalRequiredError"
            ? forkRefusal(fork, { appRoot: fork.source.root, items: error.items })
            : error,
        ),
      );
};

export const projectExposureApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectExposure,
    Effect.map(
      StateStore,
      (store) => (input: ExposureInput) =>
        approvePlan(store, input, explicitRoot, decide).pipe(Effect.asVoid),
    ),
  );

/** Approve what the project exposes. Returns the files that declare it, and the paths outside the project it reaches. */
export const admitProjectExposures = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const config = yield* Effect.serviceOption(ConfigService);
  const globalConfig = Option.isSome(config) ? yield* config.value.load : undefined;
  return yield* approvePlan(yield* StateStore, {
    landofile,
    explicit: true,
    ...(globalConfig === undefined ? {} : { globalConfig }),
  });
});

const reviewedPlans = new WeakMap<AppPlanBase["metadata"], ExposureInput>();

/** Keep the materialized inputs with in-process plan projections used by lifecycle operations. */
export const rememberProjectExposure = (plan: AppPlanBase, input: ExposureInput): void => {
  reviewedPlans.set(plan.metadata, input);
};

export const recheckProjectExposure = Effect.fnUntraced(function* (plan: AppPlanBase, mode?: "lookup-only") {
  const authorize = yield* requireProjectExposure;
  const input = reviewedPlans.get(plan.metadata);
  const file = plan.metadata.source;
  if (input !== undefined) {
    if (mode === "lookup-only" && provenanceOf(input.landofile) === undefined)
      return yield* refused(plan.root, [{ kind: "plan-exposure", file, path: [] }]);
    const store = yield* Effect.serviceOption(StateStore);
    const scoped = { ...input, plan };
    const check =
      mode === "lookup-only"
        ? Option.isNone(store)
          ? Effect.fail(refused(plan.root, [{ kind: "approval-store", file, path: [] }]))
          : approvePlan(
              store.value,
              // A lookup accepts what was approved before, and approves nothing.
              input.fork === undefined ? scoped : { ...scoped, fork: { ...input.fork, trusted: false } },
              undefined,
              () => Effect.succeed(false),
            ).pipe(Effect.provideService(PendingProjectApprovals, undefined))
        : authorize === undefined
          ? approvePlan(undefined, scoped)
          : authorize(scoped);
    yield* check.pipe(
      Effect.catchTag("LandofileValidationError", () =>
        Effect.fail(refused(plan.root, [{ kind: "plan-exposure", file, path: [] }])),
      ),
    );
    return;
  }
  if (mode === "lookup-only") {
    return yield* refused(plan.root, [{ kind: "plan-exposure", file, path: [] }]);
  }
  const services = Object.entries(plan.services);
  const [security, ...otherSecurity] = effectiveComposeSecurity(plan, file);
  if (security !== undefined) return yield* refused(plan.root, [security, ...otherSecurity]);
  for (const [name, service] of services) {
    const probe = effectiveReadiness(service);
    if (
      probe?.kind === "command" &&
      probe.executionTarget === "host" &&
      (service.readiness === undefined || service.readinessSource !== "contributed")
    ) {
      return yield* refused(plan.root, [
        {
          kind: "readiness-command",
          file,
          path: ["services", name, service.readiness === undefined ? "healthcheck" : "readiness"],
        },
      ]);
    }
  }
  const hasReviewedSources = services.some(
    ([, service]) =>
      service.mounts.some(
        (mount) =>
          mount.type === "bind" &&
          (mount.origin === "authored" || (mount.role === "app" && (mount.includes?.length ?? 0) > 0)),
      ) ||
      [...(service.secretFiles ?? []), ...(service.buildSecrets ?? [])].some(
        ({ source }) => source.kind === "file",
      ),
  );
  if (!hasReviewedSources) return;
  const root = yield* Effect.tryPromise({
    try: () => realpath(plan.root),
    catch: () => refused(plan.root, [{ kind: "project-root", file, path: [] }]),
  });
  const [first, ...rest] = yield* collectBindExposures({ plan }, [root], file).pipe(
    Effect.catchTag("LandofileValidationError", () =>
      Effect.fail(refused(root, [{ kind: "plan-exposure", file, path: [] }])),
    ),
  );
  if (first !== undefined) return yield* refused(root, [first, ...rest]);
  const secretFiles = yield* collectSecretFileExposures({ plan }, [root], file);
  const [secret, ...otherSecrets] = secretFiles.exposures;
  if (secret !== undefined) return yield* refused(root, [secret, ...otherSecrets]);
  rememberReviewedSecretFiles(plan, secretFiles.paths);
});

/**
 * Location-only diagnostics for everything but tooling and event steps, which `lintProjectHostCode`
 * lists. Lint does not grant approval or run an authored command.
 */
export const lintProjectHostAccess = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  file: string,
) {
  const appRoot = landofile.context.appRoot;
  const input = { landofile };
  const inventory = projectInventory(input, file);
  // Each collection stands alone, so a broken secret path cannot hide a bind, or the other way around.
  const mounts = yield* Effect.tryPromise(() => realpath(appRoot)).pipe(
    Effect.flatMap((root) =>
      Effect.zipWith(
        collectBindExposures(input, [root], file).pipe(Effect.orElseSucceed(() => [])),
        collectSecretFileExposures(input, [root], file).pipe(
          Effect.map(({ exposures }) => exposures),
          Effect.orElseSucceed(() => []),
        ),
        (binds, secrets) => [...binds, ...secrets],
      ),
    ),
    Effect.orElseSucceed(() => []),
  );
  const report = (finding: Pick<ConfigLintViolation, "reason" | "path" | "source" | "message">) =>
    attributeLintIssue(
      { rule: "landofile.host-access", severity: "info", ...finding },
      "effective",
      inventory.provenance.documents,
    );
  const approvals: ConfigLintViolation[] = [];
  for (const item of inventory.items) {
    if (["bind-mount", "secret-file", "unavailable-authority"].includes(item.kind)) continue;
    if (item.path[0] === "tooling" || item.path[0] === "events") continue;
    approvals.push(
      report({
        reason: item.kind,
        path: item.path,
        source: item.source,
        message: "Project host access requires approval before it takes effect.",
      }),
    );
  }
  for (const mount of mounts) {
    approvals.push(
      report({
        reason: mount.kind,
        path: mount.path,
        source: { file: mount.file, layer: "canonical", path: mount.path },
        message: `${mount.outside === undefined ? "" : `${describeOutsideFile(mount.outside.path, { kind: "path", target: mount.outside.target })}. `}Project host access requires approval before it takes effect.`,
      }),
    );
  }
  for (const source of inventory.provenance.documents) {
    if (source.form !== "typescript") continue;
    approvals.push(
      report({
        reason: "typescript",
        path: [],
        source: { file: source.file, layer: source.layer, path: [] },
        message: "A TypeScript Landofile layer requires approval before evaluation.",
      }),
    );
  }
  return approvals;
});
