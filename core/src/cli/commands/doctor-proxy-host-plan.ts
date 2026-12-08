import { resolveProxyDefaultDomain } from "@lando/engine/config/proxy-default-domain";
import { resolveRouterConfigForApp } from "@lando/engine/config/router-config";
import type { RouterFallbackReason, RouterPortSelection, RouterSchemeSelection } from "@lando/sdk/schema";
import type { RouterService } from "@lando/sdk/services";
import { Effect } from "effect";
import { PROXY_SPEC, type SubsystemSpec } from "./doctor-subsystem-checks";

export const RESTORE_PORTS_REMEDIATION =
  "Run `lando setup` in a terminal, then run `lando doctor` to check the router.";
export const URL_HINT = "Run lando info in the app to see its URL.";
const fallbackExplanation = {
  occupied: (protocol: string) => `The preferred ${protocol} port is in use by another program.`,
  "permission-denied": (protocol: string) => `Binding the preferred ${protocol} port was denied.`,
  unknown: (protocol: string) =>
    `Lando could not determine why the preferred ${protocol} port was unavailable.`,
  retained: (protocol: string) =>
    `The preferred ${protocol} port was free when Lando last checked, but Lando kept its previous selection.`,
} satisfies Record<RouterFallbackReason, (protocol: string) => string>;

const explainFallback = ({ fallbackReason, refusedBy }: RouterSchemeSelection, protocol: string) =>
  fallbackReason === undefined
    ? undefined
    : fallbackReason === "permission-denied" && refusedBy === "engine"
      ? `The container engine refused to publish the preferred ${protocol} port.`
      : fallbackExplanation[fallbackReason](protocol);

export const fallbackNeedsAttention = ({ http, https }: RouterPortSelection, portHelper = true): boolean =>
  [http.fallbackReason, https.fallbackReason].some(
    (reason) =>
      reason !== undefined && reason !== "permission-denied" && (portHelper || reason !== "retained"),
  );

export const specForMode = (
  selection: RouterPortSelection | undefined,
  policy: { readonly running: boolean; readonly mac: boolean; readonly portHelper: boolean },
): SubsystemSpec => {
  if (selection === undefined) return PROXY_SPEC;
  const { mode, http, https } = selection;
  const { running, mac, portHelper } = policy;
  switch (mode) {
    case "needs-helper":
      return !portHelper
        ? PROXY_SPEC
        : {
            ...PROXY_SPEC,
            manualRemediation: RESTORE_PORTS_REMEDIATION,
            automaticRemediation: `URLs carry :${http.port}/:${https.port}; run lando doctor --fix to enable 80/443 (${mac ? "Lando asks first" : "admin access may be requested"})`,
          };
    case "fallback": {
      if (!fallbackNeedsAttention(selection, portHelper)) return PROXY_SPEC;
      const reasons = [http.fallbackReason, https.fallbackReason];
      const steps = [
        ...(reasons.includes("occupied") ? ["free any occupied preferred ports"] : []),
        ...(reasons.includes("unknown") ? ["check whether the unverified preferred ports can be bound"] : []),
      ];
      return {
        ...PROXY_SPEC,
        recovery: "manual",
        manualRemediation: [
          explainFallback(http, "HTTP"),
          explainFallback(https, "HTTPS"),
          `Lando ${running ? "is serving on" : "last selected"} HTTP :${http.port} and HTTPS :${https.port}.`,
          URL_HINT,
          `To switch back to the preferred ports, ${steps.length === 0 ? "" : `${steps.join(" and ")}, then `}run lando setup.`,
        ]
          .filter((sentence) => sentence !== undefined)
          .join(" "),
      };
    }
    case "direct":
    case "helper":
      return PROXY_SPEC;
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
};

export const resolveProxyRepairConfig = Effect.gen(function* () {
  const defaultDomain = yield* resolveProxyDefaultDomain;
  return { defaultDomain, ...(yield* resolveRouterConfigForApp()) };
});

export const planDoctorRouterHostChanges = (
  proxy: typeof RouterService.Service,
  config: Effect.Success<typeof resolveProxyRepairConfig>,
) => {
  return (proxy.planHostChanges?.(config) ?? Effect.succeed([])).pipe(Effect.catch(() => Effect.succeed([])));
};

export const shouldPlanDoctorForwarder = (selection: RouterPortSelection | undefined): boolean =>
  selection?.mode === "fallback" &&
  selection.bindAddress === "127.0.0.1" &&
  selection.http.preferredPort === 80 &&
  selection.https.preferredPort === 443 &&
  !fallbackNeedsAttention(selection);
