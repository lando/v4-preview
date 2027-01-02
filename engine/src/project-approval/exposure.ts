import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { typeScriptApproval } from "@lando/landofile/approval-text";
import { attributeLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { HostApprovalRequiredError, type LandofileValidationError } from "@lando/sdk/errors";
import type { AppPlanBase, ConfigLintViolation, LoadScopedLandofile } from "@lando/sdk/schema";
import { ConfigService, StateStore } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";
import {
  type ApprovalGrant,
  type ApprovalRequest,
  projectRootChanged,
  requireApprovals,
  requireProjectApprovals,
  verifyNativeProjectRootPin,
} from "./authorize.ts";
import { collectEnvironmentExposures, recordedEnvironmentExposures } from "./environment-exposure.ts";
import {
  type DeclaredExposure,
  type Exposure,
  type ExposureInput,
  collectBindExposures,
  collectConfigurationExposures,
  collectSecretFileExposures,
  configurationDetail,
  exposureGrant,
  exposureItem,
  pickedByProject,
  projectInventory,
  recordedConfigurationExposures,
} from "./exposure-facts.ts";
import { managedGlobalRootPin } from "./global-defaults.ts";
import { collectInputExposures, inputExposures } from "./input-exposure.ts";
import { lintApproval, reportApprovals } from "./masking.ts";
import { rememberReviewedSecretFiles } from "./reviewed-secret-files.ts";
import { CurrentScratchApproval, type ScratchApproval, reportAtSource } from "./scratch-approval.ts";

export { rememberScratchInfrastructureMounts } from "./scratch-infrastructure.ts";
export { enrollTemplateProjectExposures, prepareTemplateProjectExposures } from "./template-exposure.ts";

const landofileInvalid = (
  appRoot: string,
  file: string,
  { message, remediation }: LandofileValidationError,
) =>
  new HostApprovalRequiredError({
    appRoot,
    items: [{ kind: "plan-exposure", file, path: [] }],
    message: `Lando can't check what the Landofile exposes, because it is invalid. ${message}`,
    remediation,
  });

const exposureGrants = Effect.fnUntraced(function* (
  root: string,
  items: readonly Exposure[],
  unplanned?: string,
) {
  const [unresolved, ...otherUnresolved] = items.filter((item) => item.unresolved === true);
  if (unresolved !== undefined)
    return yield* new HostApprovalRequiredError({
      appRoot: root,
      items: (yield* reportApprovals)([exposureItem(unresolved), ...otherUnresolved.map(exposureItem)]),
      message: ["Lando can't tell what the listed settings allow, so nobody can approve them.", unplanned]
        .filter((part) => part !== undefined)
        .join(" "),
      remediation:
        unplanned === undefined
          ? "Give each listed setting a plain value that Lando supports, in the service that uses it, then run the command again."
          : "Run `lando app:config:lint`, fix the errors it lists, then run the command again.",
    });
  return yield* Effect.forEach(items, exposureGrant);
});

const verifyScratchManaged = (
  root: string,
  items: HostApprovalRequiredError["items"],
  scratch: ScratchApproval | undefined,
) => {
  const managed = scratch?.managed;
  return managed === undefined
    ? Effect.void
    : Effect.tryPromise({
        try: async () => void (await verifyNativeProjectRootPin(managed.pin, managed.root)),
        catch: () => projectRootChanged(root, items, "scratch app's directory"),
      });
};

/** The grant of a scratch step is checked against the original pinned review, including its copy. */
export const requireScratchGrants = (
  scratch: ScratchApproval,
  root: NonNullable<ScratchApproval["managed"]>,
  grants: readonly ApprovalGrant[],
  mode: "ask" | "check",
) =>
  requireApprovals(
    {
      canonicalRoot: root.root,
      rootPin: root.pin,
      grants,
      verify: verifyScratchManaged(root.root, [{ kind: "project-root", file: root.root, path: [] }], scratch),
    },
    mode,
  ).pipe(Effect.provideService(CurrentScratchApproval, scratch), reportAtSource(scratch));

/** What the project exposes, as one request to approve it. */
const exposureRequest = Effect.fnUntraced(function* (input: ExposureInput) {
  const appRoot = input.landofile.context.appRoot;
  const { scratch } = input;
  const source = scratch?.source;
  const file = provenanceOf(input.landofile)?.landofilePath ?? join(appRoot, ".lando.yml");
  const rootItem = [{ kind: "project-root", file, path: [] }] as const;
  const root = yield* Effect.tryPromise({
    try: () => realpath(appRoot),
    catch: () => projectRootChanged(appRoot, rootItem),
  });
  const planRoot = input.plan?.root;
  const globalPin = managedGlobalRootPin(input.landofile);
  const scratchOwner = input.scratchOwner?.id === input.plan?.id ? input.scratchOwner : undefined;
  const verifyDirectory = <A>(
    verify: () => Promise<A>,
    directory?: Parameters<typeof projectRootChanged>[2],
  ) => Effect.tryPromise({ try: verify, catch: () => projectRootChanged(root, rootItem, directory) });
  const verifyProject = verifyDirectory(async () => {
    if ((await realpath(appRoot)) !== root) throw new Error("Project root changed");
    if (globalPin !== undefined) await verifyNativeProjectRootPin(globalPin, appRoot);
    if (source !== undefined) await verifyNativeProjectRootPin(source.pin, source.root);
    if (scratchOwner !== undefined) await verifyNativeProjectRootPin(scratchOwner.project, appRoot);
    else if (planRoot !== undefined && (await realpath(planRoot)) !== root)
      throw new Error("Plan root does not match the project");
  });
  const verifyManaged = verifyScratchManaged(root, rootItem, scratch).pipe(
    Effect.andThen(
      scratchOwner !== undefined && planRoot !== undefined
        ? verifyDirectory(
            async () => (await verifyNativeProjectRootPin(scratchOwner.owner, planRoot)).root,
            "scratch app's directory",
          )
        : Effect.succeed(root),
    ),
  );
  // The copy of a full fork is its project directory too, so check the managed directory first.
  const verifyRoot = Effect.tap(verifyManaged, () => verifyProject);
  const bindRoot = yield* planRoot === undefined
    ? Effect.succeed(root)
    : scratchOwner === undefined
      ? verifyDirectory(() => realpath(planRoot))
      : verifyRoot;
  if (globalPin !== undefined || scratch !== undefined) yield* verifyRoot;
  // An app needs no approval for its own files, so its fork needs none for them either.
  const roots = [...new Set([bindRoot, root, ...(source === undefined ? [] : [source.root])])];
  const secretFiles =
    input.agent === undefined ? yield* collectSecretFileExposures(input, roots, file) : undefined;
  const items = [
    ...(yield* collectConfigurationExposures(input, file)),
    ...(input.agent === undefined
      ? [
          ...(yield* collectBindExposures(input, roots, file)),
          ...(yield* collectInputExposures(input, roots, file)),
          ...collectEnvironmentExposures(input, file),
        ]
      : []),
    ...(secretFiles?.exposures ?? []),
  ];
  const rememberSecretFiles = () => {
    if (input.plan !== undefined && secretFiles !== undefined)
      rememberReviewedSecretFiles(input.plan, secretFiles.paths);
  };
  const request: ApprovalRequest = {
    canonicalRoot: source?.root ?? root,
    grants: yield* exposureGrants(root, items, input.unplanned),
    verify: Effect.asVoid(verifyRoot),
    rootPin: (source ?? scratch?.managed)?.pin ?? globalPin,
  };
  return { request, rememberSecretFiles };
});

const approveExposures = Effect.fnUntraced(
  function* <E, R>(input: ExposureInput, approve: (request: ApprovalRequest) => Effect.Effect<void, E, R>) {
    const { request, rememberSecretFiles } = yield* exposureRequest(input);
    yield* approve(request);
    rememberSecretFiles();
    return request.grants;
  },
  (approval, { scratch }) =>
    scratch === undefined
      ? approval
      : approval.pipe(Effect.provideService(CurrentScratchApproval, scratch), reportAtSource(scratch)),
);

/** `grants` are asked about together with what the project exposes. */
export const requireProjectExposures = (
  input: ExposureInput,
  mode: "ask" | "check",
  grants: readonly ApprovalGrant[] = [],
) =>
  approveExposures(input, (request) =>
    requireApprovals({ ...request, grants: [...request.grants, ...grants] }, mode),
  );

/** Approve everything the project exposes, and return it. Only a planned project shows what a start covers. */
export const admitProjectExposures = Effect.fnUntraced(function* (
  project: Pick<ExposureInput, "landofile" | "services" | "tasks" | "unplanned" | "unfilled">,
) {
  const config = yield* Effect.serviceOption(ConfigService);
  const globalConfig = Option.isSome(config) ? yield* config.value.load : undefined;
  const stateStore = yield* StateStore;
  const grants = yield* approveExposures(
    { ...project, ...(globalConfig === undefined ? {} : { globalConfig }) },
    (request) => requireProjectApprovals(stateStore, request, () => Effect.succeed(true)),
  );
  return grants.flatMap(({ items }) => items);
});

const reviewedPlans = new WeakMap<AppPlanBase["metadata"], ExposureInput>();

/** Keep the materialized inputs with in-process plan projections used by lifecycle operations. */
export const rememberProjectExposure = (plan: AppPlanBase, input: ExposureInput): void => {
  reviewedPlans.set(plan.metadata, input);
};
export const reviewedInput = (plan: AppPlanBase) => reviewedPlans.get(plan.metadata);

/** What the project of a plan exposes. None for a plan that Lando did not just make. */
export const planExposureGrants = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const input = reviewedInput(plan);
  return input === undefined ? [] : (yield* exposureRequest({ ...input, plan })).request.grants;
});

/** Container invocations can run without activation, but still use the project's environment grants. */
export const planEnvironmentGrants = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const input = reviewedInput(plan);
  const file = plan.metadata.source;
  const exposures =
    input === undefined
      ? recordedEnvironmentExposures(plan, file, (yield* resolveScopedHostEnv(process.env)) ?? {})
      : collectEnvironmentExposures(input, file);
  return yield* Effect.forEach(exposures, exposureGrant);
});

export const recheckProjectExposure = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  mode: "ask" | "check" = "check",
  additionalGrants: readonly ApprovalGrant[] = [],
) {
  const input = reviewedInput(plan);
  const file = plan.metadata.source;
  if (input !== undefined) {
    yield* requireProjectExposures({ ...input, plan }, mode, additionalGrants).pipe(
      Effect.catchTag("LandofileValidationError", (error) =>
        Effect.fail(landofileInvalid(plan.root, file, error)),
      ),
      reportAtSource(input.scratch),
    );
    return;
  }
  // A plan that a provider recorded comes without its Landofile, but holds all that an approval covers.
  const settings = recordedConfigurationExposures(plan, file);
  const environment = recordedEnvironmentExposures(
    plan,
    file,
    (yield* resolveScopedHostEnv(process.env)) ?? {},
  );
  const readsHost = Object.values(plan.services).some(
    ({ mounts, secretFiles = [], buildSecrets = [] }) =>
      mounts.some((mount) => mount.type === "bind" && pickedByProject([plan.root], mount)) ||
      [...secretFiles, ...buildSecrets].some(({ source }) => source.kind === "file"),
  );
  if (settings.length === 0 && environment.length === 0 && !readsHost) return;
  const root = yield* Effect.tryPromise({
    try: () => realpath(plan.root),
    catch: () => projectRootChanged(plan.root, [{ kind: "project-root", file, path: [] }]),
  });
  const binds = yield* collectBindExposures({ plan }, [root], file).pipe(
    Effect.catchTag("LandofileValidationError", (error) => Effect.fail(landofileInvalid(root, file, error))),
  );
  const { exposures, paths } = yield* collectSecretFileExposures({ plan }, [root], file);
  const grants = yield* exposureGrants(root, [...settings, ...binds, ...exposures, ...environment]);
  yield* requireApprovals({ canonicalRoot: root, grants }, "check");
  rememberReviewedSecretFiles(plan, paths);
});

type HostAccessFinding = Pick<ConfigLintViolation, "reason" | "path" | "source" | "message" | "detail">;

const hostAccessFinding =
  (documents: ReturnType<typeof projectInventory>["provenance"]["documents"]) =>
  (finding: HostAccessFinding) =>
    attributeLintIssue(
      { rule: "landofile.host-access", severity: "info", ...finding },
      "effective",
      documents,
    );

const exposureFinding = Effect.fnUntraced(function* (
  exposure: DeclaredExposure,
  report: ReturnType<typeof hostAccessFinding>,
) {
  const approval = yield* lintApproval(exposure);
  const at = (path: Exposure["path"]) =>
    report({
      reason: exposure.kind,
      path: exposure.composedPath,
      source: { file: exposure.file, layer: exposure.layer, path },
      ...approval,
    });
  const finding = at(exposure.path);
  // An entry of an inline list has no line of its own, so point at the list.
  const { line, column } = finding.line === undefined ? at(exposure.path.slice(0, -1)) : finding;
  return {
    ...finding,
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
  };
});

/** What `collect` finds from the project's root. Lint leaves out what it can't tell. */
const lintExposures = (
  { landofile }: Pick<ExposureInput, "landofile">,
  collect: (roots: readonly string[]) => Effect.Effect<readonly DeclaredExposure[], unknown>[],
  report: ReturnType<typeof hostAccessFinding>,
) =>
  Effect.tryPromise(() => realpath(landofile.context.appRoot)).pipe(
    // Each one stands alone, so a broken secret path cannot hide a bind, or the other way around.
    Effect.flatMap((root) =>
      Effect.forEach(collect([root]), (found) => found.pipe(Effect.orElseSucceed(() => []))),
    ),
    Effect.orElseSucceed(() => []),
    Effect.flatMap((found) => Effect.forEach(found.flat(), (exposure) => exposureFinding(exposure, report))),
  );

/**
 * What a project asks to use, except for tooling and event steps, which `lintProjectHostCode` lists, and
 * the inputs of `lintProjectInputs`. Lint does not grant approval or run an authored command.
 */
export const lintProjectHostAccess = Effect.fnUntraced(function* (
  landofile: LoadScopedLandofile,
  file: string,
) {
  const config = yield* Effect.serviceOption(ConfigService);
  const globalConfig = Option.isSome(config) ? yield* config.value.load : undefined;
  const input = { landofile, ...(globalConfig === undefined ? {} : { globalConfig }) };
  const inventory = projectInventory(input, file);
  const report = hostAccessFinding(inventory.provenance.documents);
  const approvals: ConfigLintViolation[] = [];
  for (const item of inventory.items) {
    const { kind, path, source } = item;
    if (path[0] === "tooling" || path[0] === "events") continue;
    const place = { reason: kind, path, source };
    switch (kind) {
      case "container-security":
      case "agent-forwarding":
      case "readiness-command": {
        const at = { file: "file" in source ? (source.file ?? file) : file, path: source.path };
        const describe = configurationDetail(kind, item, inventory);
        approvals.push(report({ ...place, ...(yield* lintApproval({ kind, ...at, describe })) }));
        break;
      }
      case "agent-sandbox":
        approvals.push(report({ ...place, message: "Lando asks before it runs this agent sandbox." }));
        break;
      default:
    }
  }
  approvals.push(
    ...(yield* lintExposures(
      input,
      (roots) => [
        collectBindExposures(input, roots, file),
        Effect.map(collectSecretFileExposures(input, roots, file), ({ exposures }) => exposures),
      ],
      report,
    )),
  );
  for (const source of inventory.provenance.documents) {
    if (source.form !== "typescript") continue;
    approvals.push(
      report({
        reason: "typescript",
        path: [],
        source: { file: source.file, layer: source.layer, path: [] },
        ...(yield* lintApproval(typeScriptApproval(source.file))),
      }),
    );
  }
  return approvals;
});

/**
 * The env files, build folders, variables and secret references a project asks to use. Their paths and
 * names can hold what only planning knows.
 */
export const lintProjectInputs = Effect.fnUntraced(function* (
  project: Pick<ExposureInput, "landofile" | "tasks" | "unfilled">,
  file: string,
) {
  const config = yield* Effect.serviceOption(ConfigService);
  const globalConfig = Option.isSome(config) ? yield* config.value.load : undefined;
  const input = { ...project, ...(globalConfig === undefined ? {} : { globalConfig }) };
  return yield* lintExposures(
    input,
    (roots) => [
      ...inputExposures(input, roots, file).map((found) =>
        Effect.map(found, (exposures) => exposures.filter(({ unresolved }) => unresolved !== true)),
      ),
      Effect.sync(() => collectEnvironmentExposures(input, file)),
    ],
    hostAccessFinding(provenanceOf(input.landofile)?.documents ?? []),
  );
});
