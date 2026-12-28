import { resolveRouterConfigForApp } from "@lando/engine/config/router-config";
import { unavailableRouterReason } from "@lando/engine/subsystems/proxy/api";
import type { RouterPortSelection } from "@lando/sdk/schema";
import { InteractionService, PathsService, PrivilegeService, type RouterService } from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";
import { approveHostChanges, askingInteraction } from "../host-changes/approve";
import type { DoctorFinding } from "./doctor-contract";
import { type DoctorDeferredFix, deferDoctorHostFix } from "./doctor-host-fix";
import {
  RESTORE_PORTS_REMEDIATION,
  URL_HINT,
  fallbackNeedsAttention,
  planDoctorRouterHostChanges,
  shouldPlanDoctorForwarder,
  specForMode,
} from "./doctor-proxy-host-plan";
import {
  PROXY_SPEC,
  type SubsystemSpec,
  buildDegradedCheck,
  isReadySubsystemId,
  passCheck,
} from "./doctor-subsystem-checks";

class RouterPortsNotRestored extends Schema.TaggedError<RouterPortsNotRestored>()("RouterPortsNotRestored", {
  message: Schema.String,
  remediation: Schema.NonEmptyString,
}) {}

class RouterPortHelperCleanupPending extends Schema.TaggedError<RouterPortHelperCleanupPending>()(
  "RouterPortHelperCleanupPending",
  { message: Schema.String, remediation: Schema.NonEmptyString },
) {}

const CLEANUP_SPEC: SubsystemSpec = {
  ...PROXY_SPEC,
  automaticRemediation: "Port helper cleanup is pending. Run `lando doctor --fix` to approve removal.",
  manualRemediation: "Port helper cleanup is pending. Run `lando setup` in a terminal and approve removal.",
};

const acquisitionContext = (selection: RouterPortSelection | undefined): Record<string, string> => {
  if (selection === undefined) return {};
  if (selection.mode !== "fallback") return { acquisitionMode: selection.mode };
  const { http, https } = selection;
  return {
    acquisitionMode: selection.mode,
    httpPort: String(http.port),
    httpsPort: String(https.port),
    ...(http.fallbackReason === undefined ? {} : { httpFallbackReason: http.fallbackReason }),
    ...(https.fallbackReason === undefined ? {} : { httpsFallbackReason: https.fallbackReason }),
    ...(http.refusedBy === "engine" ? { httpRefusedBy: http.refusedBy } : {}),
    ...(https.refusedBy === "engine" ? { httpsRefusedBy: https.refusedBy } : {}),
  };
};

/** The router's finding, and under `--fix` the fix doctor runs once its section progress is done. */
export interface ProxyCheck {
  readonly finding: DoctorFinding;
  readonly fix?: DoctorDeferredFix;
}

export const buildProxyCheck = Effect.fnUntraced(function* (
  proxy: typeof RouterService.Service,
  fix: boolean,
): Effect.fn.Return<ProxyCheck, never> {
  const unavailable = unavailableRouterReason(proxy);
  if (unavailable !== undefined)
    // Setup cannot select a router either, so the selection failure is the only actionable fix.
    return {
      finding: yield* buildDegradedCheck(
        {
          ...PROXY_SPEC,
          recovery: "manual",
          manualRemediation: `${unavailable.message} ${unavailable.remediation}`,
          manualCommand: null,
        },
        { subsystem: "router", subsystemId: proxy.id, ready: "false", routerId: unavailable.proxyId },
        fix,
      ),
    };
  const status = yield* Effect.result(proxy.status);
  const state = Result.isSuccess(status) ? status.success.state : undefined;
  const readSelection =
    proxy.portSelection?.pipe(Effect.catch(() => Effect.succeed(undefined))) ?? Effect.succeed(undefined);
  const selection = yield* readSelection;
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const mac = paths?.platform === "darwin";
  const config = yield* resolveRouterConfigForApp();
  const proposals =
    !config.portHelper || (fix && mac && shouldPlanDoctorForwarder(selection))
      ? yield* planDoctorRouterHostChanges(proxy, config)
      : undefined;
  const cleanupPending = !config.portHelper && (proposals?.length ?? 0) > 0;
  const pendingForwarder = config.portHelper && (proposals?.length ?? 0) > 0;
  const running = isReadySubsystemId(proxy.id) && state === "running";
  const context = {
    subsystem: "router",
    subsystemId: proxy.id,
    ready: String(running),
    ...(config.portHelper ? {} : { portHelper: "disabled" }),
    ...(cleanupPending ? { portHelperCleanup: "pending" } : {}),
    ...(state === undefined ? {} : { state }),
  };
  const spec = cleanupPending
    ? CLEANUP_SPEC
    : !pendingForwarder
      ? specForMode(selection, { running, mac, portHelper: config.portHelper })
      : {
          ...PROXY_SPEC,
          automaticRemediation:
            "Run lando doctor --fix to install the macOS loopback forwarder (Lando asks first).",
        };
  if (
    running &&
    spec.recovery === "automatic" &&
    (!config.portHelper || selection?.mode !== "needs-helper") &&
    !pendingForwarder &&
    !cleanupPending
  ) {
    return {
      finding: passCheck(spec, {
        ...context,
        ...acquisitionContext(selection),
        ...(selection?.mode === "fallback" ? { urlHint: URL_HINT } : {}),
      }),
    };
  }
  const finding = yield* buildDegradedCheck(
    spec,
    { ...context, ...acquisitionContext(selection) },
    fix && spec.recovery === "manual",
    undefined,
    !cleanupPending && spec.recovery === "automatic" && Result.isFailure(status) ? status.failure : undefined,
  );
  if (!fix || spec.recovery !== "automatic") return { finding };

  const repair = Effect.fnUntraced(function* () {
    let after: RouterPortSelection | undefined;
    let liveState: string | undefined;
    let cleanupReported = false;
    const finding = yield* buildDegradedCheck(spec, context, true, () =>
      Effect.gen(function* () {
        const outcomes = yield* Effect.scoped(
          Effect.gen(function* () {
            // Doctor has no `--yes`: modifying the helper requires a terminal answer.
            const run = yield* approveHostChanges({
              command: "doctor",
              proposals: proposals ?? (yield* proxy.planHostChanges?.(config) ?? Effect.succeed([])),
              yes: false,
              optInFlags: new Set(),
              interaction: yield* askingInteraction(
                Option.getOrUndefined(yield* Effect.serviceOption(InteractionService)),
                false,
              ),
              privilege: Option.getOrUndefined(yield* Effect.serviceOption(PrivilegeService)),
            });
            yield* proxy.setup(config, { intent: "configure", hostChanges: run.applier });
            return run.outcomes();
          }),
        );
        after = yield* readSelection;
        const live = yield* Effect.result(proxy.status);
        liveState = Result.isSuccess(live) ? live.success.state : undefined;
        if (
          cleanupPending &&
          outcomes.some(({ outcome }) => outcome !== "applied" && outcome !== "already-satisfied")
        ) {
          cleanupReported = true;
          return yield* new RouterPortHelperCleanupPending({
            message: "Port helper cleanup is pending.",
            remediation: CLEANUP_SPEC.manualRemediation,
          });
        }
        const routerNotRunning =
          liveState !== "running" && (!config.portHelper || after?.mode === "fallback");
        if (
          routerNotRunning ||
          (config.portHelper &&
            (after?.mode === "needs-helper" ||
              (after?.mode === "fallback" &&
                (pendingForwarder || selection?.mode === "needs-helper" || fallbackNeedsAttention(after)))))
        ) {
          return yield* new RouterPortsNotRestored({
            message: routerNotRunning
              ? "Router is not running after setup."
              : "Router is still serving on high ports after setup.",
            remediation: config.portHelper ? RESTORE_PORTS_REMEDIATION : PROXY_SPEC.manualRemediation,
          });
        }
      }),
    );
    const { portHelperCleanup, ...findingContext } = finding.context;
    const settledContext: DoctorFinding["context"] = {
      ...findingContext,
      ...(finding.status === "pass" || portHelperCleanup === undefined ? {} : { portHelperCleanup }),
      ...acquisitionContext(after ?? selection),
      ...(liveState === undefined ? {} : { state: liveState }),
    };
    if (cleanupReported) {
      // Consent or the router already emitted the command's cleanup warning.
      const { fixError: _reported, ...context } = settledContext;
      return { ...finding, context, solutions: [] };
    }
    if (after?.mode !== "fallback") return { ...finding, context: settledContext };
    const ready = isReadySubsystemId(proxy.id) && liveState === "running";
    const liveContext = { ...settledContext, state: liveState ?? "unknown", ready: String(ready) };
    if (cleanupPending && finding.status !== "pass") return { ...finding, context: liveContext };
    const fallbackSpec = specForMode(after, { running: ready, mac, portHelper: config.portHelper });
    if (fallbackSpec.recovery === "manual") {
      const { solutions } = yield* buildDegradedCheck(fallbackSpec, liveContext, false);
      return { ...finding, context: liveContext, solutions };
    }
    // A running permission-only fallback needs no remedy, but cannot turn a failed repair into a pass.
    if (ready) return { ...finding, context: { ...liveContext, urlHint: URL_HINT }, solutions: [] };
    return { ...finding, context: liveContext };
  });
  // Installing the helper asks first and may need sudo, so doctor runs it after its progress tree.
  return {
    finding,
    fix: yield* deferDoctorHostFix(
      spec.name,
      Effect.map(repair(), (settled) => [settled]),
    ),
  };
});
