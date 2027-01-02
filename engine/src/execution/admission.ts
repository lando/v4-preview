import type { ResolvedAppTarget } from "@lando/landofile/app-resolution";
import { hostPathIsAbsolute } from "@lando/paths/host-directory";
import type { App, ExecAppOptions } from "@lando/sdk/app";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionPolicy } from "@lando/sdk/execution";
import type { AppliedAppPlan, SecretFileSource, ServicePlan } from "@lando/sdk/schema";
import type { ExecTarget, RuntimeProviderShape, ToolingEngine } from "@lando/sdk/services";
import { Cause, Context, Effect } from "effect";

export type AdmissionError = ExecutionPolicyError | ExecutionSessionClosedError;
export const isAdmissionError = (error: unknown): error is AdmissionError =>
  error instanceof ExecutionPolicyError || error instanceof ExecutionSessionClosedError;

export const hasAdmissionFailure = (cause: Cause.Cause<unknown>) =>
  // A release defect can turn the original typed refusal into a Die. Stop
  // dispatch in either case without reclassifying the cause for reporting.
  cause.reasons.some((reason) =>
    Cause.isFailReason(reason)
      ? isAdmissionError(reason.error)
      : Cause.isDieReason(reason) && isAdmissionError(reason.defect),
  );

type HostKind = Extract<ExecutionPolicy["operations"][number], "host-argv" | "host-shell">;
type HostPreflight = (kind: HostKind) => Effect.Effect<void, AdmissionError>;
type HostDecision = (kind: HostKind, cwd: string) => Effect.Effect<string, AdmissionError>;

const denied = () =>
  new ExecutionPolicyError({
    message: "Host execution is not authorized for this invocation.",
    remediation: "Grant the requested host operation and an authorized source directory.",
  });

/** Snapshot operation grants and consult the owner's live scope at preflight and dispatch.
 * Dispatch also checks the pinned directory. Its caller resolves cwd against its own root. */
export const makeHostDecision = (
  operations: ExecutionPolicy["operations"],
  ensureOpen: Effect.Effect<void, AdmissionError>,
  sourceDirectory: (cwd: string) => Effect.Effect<string, ExecutionPolicyError>,
): { readonly preflightHost: HostPreflight; readonly authorizeHost: HostDecision } => {
  const grants = new Set(operations.filter((kind) => kind === "host-argv" || kind === "host-shell"));
  const preflightHost: HostPreflight = Effect.fnUntraced(function* (kind) {
    yield* ensureOpen;
    if (!grants.has(kind)) return yield* denied();
  });
  const authorizeHost: HostDecision = Effect.fnUntraced(function* (kind, cwd) {
    yield* preflightHost(kind);
    if (!hostPathIsAbsolute(cwd)) return yield* denied();
    const canonical = yield* sourceDirectory(cwd);
    yield* ensureOpen;
    if (!hostPathIsAbsolute(canonical)) return yield* denied();
    return canonical;
  });
  return { preflightHost, authorizeHost };
};

/** Each check sees the actual objects reaching that receiver. IDs alone cannot establish ownership. */
export type ServiceIntent =
  | { readonly kind: "handle"; readonly handle: App; readonly target: ResolvedAppTarget }
  | { readonly kind: "app"; readonly target: ResolvedAppTarget; readonly options: ExecAppOptions }
  | {
      readonly kind: "provider" | "placement";
      readonly target: ResolvedAppTarget;
      readonly service: ServicePlan;
      readonly provider: RuntimeProviderShape;
      readonly applied?: AppliedAppPlan | undefined;
    }
  | {
      readonly kind: "tooling";
      readonly tool: string;
      readonly hook: boolean;
      readonly provider?: RuntimeProviderShape;
      readonly engine?: ToolingEngine["Service"];
      readonly target: ExecTarget;
      readonly service: ServicePlan;
    }
  | {
      readonly kind: "dispatch";
      readonly phase: "prepare" | "subscribe";
      readonly command: readonly string[];
      readonly provider: RuntimeProviderShape;
      readonly target: ExecTarget;
      readonly service: ServicePlan;
    };

/**
 * Private invocation state, never a retained service. A receiver needs the caller's
 * live decision, not a snapshot of grants taken when the app was opened.
 * Private handlers only. There is no public session installation.
 */
interface InvocationAdmission {
  readonly authorizeService?: (intent: ServiceIntent) => Effect.Effect<void, AdmissionError>;
  readonly preflightHost?: HostPreflight;
  readonly authorizeHost?: HostDecision;
  readonly authorizeSecret: (reference: string) => Effect.Effect<void, AdmissionError>;
}

export const ExecutionAdmission = Context.Reference<InvocationAdmission | undefined>(
  "@lando/engine/ExecutionAdmission",
  { defaultValue: () => undefined },
);

// An explicit store reference cannot authorize a host path or variable name.
export const checkSecretSources = Effect.fnUntraced(function* (
  grants: readonly { readonly source: SecretFileSource }[] | undefined,
) {
  if (grants === undefined || (yield* ExecutionAdmission) === undefined) return;
  if (grants.some(({ source }) => source.kind !== "value"))
    return yield* new ExecutionPolicyError({
      message: "This invocation cannot read secrets from host files or environment variables.",
      remediation: "Use a permitted secret store reference.",
    });
});

/** Only an absent invocation retains legacy dispatch. A secret-only decision cannot grant host work. */
export const authorizeHost: HostDecision = Effect.fnUntraced(function* (kind, cwd) {
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return cwd;
  if (!admission.authorizeHost) return yield* denied();
  return yield* admission.authorizeHost(kind, cwd);
});

/** Decide only the operation kind. Dispatch still authorizes its own source directory. */
export const preflightHost: HostPreflight = Effect.fnUntraced(function* (kind) {
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return;
  if (!admission.preflightHost) return yield* denied();
  yield* admission.preflightHost(kind);
});

const serviceDenied = () =>
  new ExecutionPolicyError({
    message: "No service environment is bound to this invocation.",
    remediation: "Use a verified environment binding.",
  });

/** An issuer must independently verify the exact bound environment and live caller.
 * Neither an operation grant nor a matching mutable target proves ownership. */
export const makeServiceDecision = (
  policy: Pick<ExecutionPolicy, "operations" | "mutableEnvironments">,
  live: Effect.Effect<void, AdmissionError>,
  verify?: (intent: ServiceIntent) => "owned" | "borrowed" | undefined,
) => {
  const permitted = policy.operations.includes("service");
  const tooling = policy.operations.includes("tooling");
  const hooks = policy.operations.includes("hooks");
  const owned = policy.mutableEnvironments.some((target) => target.kind === "owned");
  const borrowed = new Set(
    policy.mutableEnvironments.flatMap((target) => (target.kind === "borrowed" ? [target.appId] : [])),
  );
  return Effect.fnUntraced(function* (intent: ServiceIntent) {
    yield* live;
    if (!permitted || !verify) return yield* serviceDenied();
    const plan = intent.target.plan;
    if (!plan) return yield* serviceDenied();
    if (intent.kind === "tooling" && (!tooling || !owned || (intent.hook && !hooks)))
      return yield* serviceDenied();
    if (
      (intent.kind === "dispatch" || intent.kind === "tooling") &&
      (intent.target.app !== plan.id ||
        intent.service.name !== intent.target.service ||
        plan.services[intent.target.service] !== intent.service)
    )
      return yield* serviceDenied();
    const binding = verify(intent);
    if (binding === "owned" && owned) return;
    if (intent.kind !== "tooling" && binding === "borrowed" && borrowed.has(plan.id)) return;
    return yield* serviceDenied();
  });
};

/** Check before preparation and repeat with the same invocation at stream subscription. */
export const authorizeService = Effect.fnUntraced(function* (
  intent: ServiceIntent | undefined,
  expected?: InvocationAdmission,
) {
  const admission = yield* ExecutionAdmission;
  if (expected !== undefined && admission !== expected) return yield* serviceDenied();
  if (admission === undefined) return;
  if (intent === undefined || !admission.authorizeService) return yield* serviceDenied();
  yield* admission.authorizeService(intent);
  return admission;
});

/** This work has no supported binding in a managed invocation. */
export const requireUnmanagedService = Effect.asVoid(authorizeService(undefined));
