import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { typeScriptApproval } from "@lando/landofile/approval-text";
import { attributeLintIssue } from "@lando/landofile/lint";
import { provenanceOf } from "@lando/landofile/provenance";
import { HostApprovalRequiredError, type LandofileValidationError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ConfigLintViolation,
  type LoadScopedLandofile,
  effectiveReadiness,
} from "@lando/sdk/schema";
import { ConfigService, StateStore } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import {
  type ApprovalGrant,
  type ApprovalRequest,
  projectRootChanged,
  requireApprovals,
  requireProjectApprovals,
  verifyNativeProjectRootPin,
} from "./authorize.ts";
import {
  type Exposure,
  type ExposureInput,
  collectBindExposures,
  collectConfigurationExposures,
  collectSecretFileExposures,
  configurationDetail,
  effectiveComposeSecurity,
  exposureGrant,
  exposureItem,
  projectInventory,
  refused,
} from "./exposure-facts.ts";
import { readinessDetail } from "./exposure-text.ts";
import { managedGlobalRootPin } from "./global-defaults.ts";
import { lintApproval, reportApprovals } from "./masking.ts";
import { rememberReviewedSecretFiles } from "./reviewed-secret-files.ts";
import { ScratchForkApproval, reportAtSource } from "./scratch-fork.ts";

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

/** What the project exposes, as one request to approve it. */
const exposureRequest = Effect.fnUntraced(function* (input: ExposureInput) {
  const appRoot = input.landofile.context.appRoot;
  const { fork } = input;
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
    if (fork !== undefined) await verifyNativeProjectRootPin(fork.source.pin, fork.source.root);
    if (scratchOwner !== undefined) await verifyNativeProjectRootPin(scratchOwner.project, appRoot);
    else if (planRoot !== undefined && (await realpath(planRoot)) !== root)
      throw new Error("Plan root does not match the project");
  });
  const verifyManaged = verifyDirectory(async () => {
    if (fork?.managed !== undefined) await verifyNativeProjectRootPin(fork.managed.pin, fork.managed.root);
    if (scratchOwner !== undefined && planRoot !== undefined)
      return (await verifyNativeProjectRootPin(scratchOwner.owner, planRoot)).root;
    return root;
  }, "scratch app's directory");
  // The copy of a full fork is its project directory too, so check the managed directory first.
  const verifyRoot = Effect.tap(verifyManaged, () => verifyProject);
  const bindRoot = yield* planRoot === undefined
    ? Effect.succeed(root)
    : scratchOwner === undefined
      ? verifyDirectory(() => realpath(planRoot))
      : verifyRoot;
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
  const [unresolved, ...otherUnresolved] = items.filter((item) => item.unresolved === true);
  if (unresolved !== undefined)
    return yield* new HostApprovalRequiredError({
      appRoot: root,
      items: (yield* reportApprovals)([exposureItem(unresolved), ...otherUnresolved.map(exposureItem)]),
      message: "Lando can't tell what the listed settings allow, so nobody can approve them.",
      remediation:
        "Give each listed setting a plain value that Lando supports, in the service that uses it, then run the command again.",
    });
  const request: ApprovalRequest = {
    canonicalRoot: fork?.source.root ?? root,
    grants: yield* Effect.forEach(items, exposureGrant),
    verify: Effect.asVoid(verifyRoot),
    rootPin: fork?.source.pin ?? globalPin,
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
  (approval, { fork }) =>
    fork === undefined
      ? approval
      : approval.pipe(Effect.provideService(ScratchForkApproval, fork), reportAtSource(fork)),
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
  project: Pick<ExposureInput, "landofile" | "services">,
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

export const recheckProjectExposure = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  mode: "ask" | "check" = "check",
) {
  const input = reviewedInput(plan);
  const file = plan.metadata.source;
  if (input !== undefined) {
    yield* requireProjectExposures({ ...input, plan }, mode).pipe(
      Effect.catchTag("LandofileValidationError", (error) =>
        Effect.fail(landofileInvalid(plan.root, file, error)),
      ),
      reportAtSource(input.fork),
    );
    return;
  }
  const services = Object.entries(plan.services);
  const [security, ...otherSecurity] = effectiveComposeSecurity(plan, file);
  const report = yield* reportApprovals;
  if (security !== undefined)
    return yield* refused(plan.root, report([exposureItem(security), ...otherSecurity.map(exposureItem)]));
  for (const [name, service] of services) {
    const probe = effectiveReadiness(service);
    if (
      probe?.kind === "command" &&
      probe.executionTarget === "host" &&
      (service.readiness === undefined || service.readinessSource !== "contributed")
    ) {
      return yield* refused(
        plan.root,
        report([
          {
            kind: "readiness-command",
            file,
            path: ["services", name, service.readiness === undefined ? "healthcheck" : "readiness"],
            describe: (text) => readinessDetail(text, name, probe.command),
          },
        ]),
      );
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
    catch: () => projectRootChanged(plan.root, [{ kind: "project-root", file, path: [] }]),
  });
  const [first, ...rest] = yield* collectBindExposures({ plan }, [root], file).pipe(
    Effect.catchTag("LandofileValidationError", (error) => Effect.fail(landofileInvalid(root, file, error))),
  );
  if (first !== undefined)
    return yield* refused(root, report([exposureItem(first), ...rest.map(exposureItem)]));
  const secretFiles = yield* collectSecretFileExposures({ plan }, [root], file);
  const [secret, ...otherSecrets] = secretFiles.exposures;
  if (secret !== undefined)
    return yield* refused(root, report([exposureItem(secret), ...otherSecrets.map(exposureItem)]));
  rememberReviewedSecretFiles(plan, secretFiles.paths);
});

/**
 * What a project asks to use, except for tooling and event steps, which `lintProjectHostCode` lists. Lint does not grant approval or run an authored command.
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
  const report = (finding: Pick<ConfigLintViolation, "reason" | "path" | "source" | "message" | "detail">) =>
    attributeLintIssue(
      { rule: "landofile.host-access", severity: "info", ...finding },
      "effective",
      inventory.provenance.documents,
    );
  const approvals: ConfigLintViolation[] = [];
  for (const { kind, path, source } of inventory.items) {
    if (path[0] === "tooling" || path[0] === "events") continue;
    const place = { reason: kind, path, source };
    switch (kind) {
      case "container-security":
      case "router-bind":
      case "agent-forwarding":
      case "readiness-command": {
        const at = { file: "file" in source ? (source.file ?? file) : file, path: source.path };
        const describe = configurationDetail(kind, path, inventory);
        approvals.push(report({ ...place, ...(yield* lintApproval({ kind, ...at, describe })) }));
        break;
      }
      case "agent-sandbox":
        approvals.push(report({ ...place, message: "Lando asks before it runs this agent sandbox." }));
        break;
      default:
    }
  }
  for (const mount of mounts) {
    const approval = yield* lintApproval(mount);
    const at = (path: Exposure["path"]) =>
      report({
        reason: mount.kind,
        path: mount.composedPath,
        source: { file: mount.file, layer: mount.layer, path },
        ...approval,
      });
    const finding = at(mount.path);
    // An entry of an inline list has no line of its own, so point at the list.
    const { line, column } = finding.line === undefined ? at(mount.path.slice(0, -1)) : finding;
    approvals.push({
      ...finding,
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
    });
  }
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
