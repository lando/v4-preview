import { type RouterPortFailure, RouterPortsExhausted } from "@lando/sdk/errors";
import type { PortNumber, RouterFallbackReason } from "@lando/sdk/schema";
import type { OccupiedPeerHolder } from "./occupied-port-warning.ts";
import type { AcquisitionNotice } from "./port-acquisition-notices.ts";
import type { AcquisitionState } from "./port-acquisition-record.ts";
import type { ProxyPaths } from "./proxy-types.ts";

export type BindOutcome =
  | { readonly kind: "success" }
  | { readonly kind: "EADDRINUSE"; readonly code: "EADDRINUSE" }
  | { readonly kind: "EACCES"; readonly code: "EACCES" | "EPERM" }
  | { readonly kind: "other-error"; readonly code?: string };

export type ForwardOutcome = { readonly kind: "success" } | { readonly kind: "failure" };

export type SchemeProbe = {
  readonly bind: BindOutcome;
  readonly forward: ForwardOutcome;
  readonly holder?: string;
  readonly holderPid?: number;
  readonly holderCmdline?: string;
  readonly holderSystemdUnit?: string;
  /** The host's socket-helper units carry Lando's marker, so a `lando-proxy-*` holder is Lando's. */
  readonly socketProxyMarked?: boolean;
  /** Attribution for a peer Lando install's container or runtime holding the preferred port. */
  readonly peer?: OccupiedPeerHolder;
};

export type AcquisitionFingerprint = {
  readonly http: readonly number[];
  readonly https: readonly number[];
  readonly bindAddress: string;
};

export type EngineVerdict = Exclude<RouterFallbackReason, "retained">;
type SelectionProbe = SchemeProbe & {
  readonly skipPermissionDetail?: boolean;
  readonly engineRefusal?: EngineVerdict;
};
export type SelectionProbes = {
  readonly http: SelectionProbe;
  readonly https: SelectionProbe;
  readonly platform?: ProxyPaths["platform"];
};

export type PortPair = { readonly httpPort: PortNumber; readonly httpsPort: PortNumber };
type SelectionFields<T extends AcquisitionState> = T extends AcquisitionState
  ? Pick<T, "mode" | "fallbackReasons" | "refusedBy">
  : never;

export type AcquisitionDecision = PortPair &
  SelectionFields<AcquisitionState> & {
    readonly notices: readonly AcquisitionNotice[];
    readonly fingerprint: AcquisitionFingerprint;
  };

export type DirectOrFallback = Extract<AcquisitionDecision, { readonly mode: "direct" | "fallback" }>;

type HostOutcome = "occupied" | "permission-denied" | "unknown";

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

const hostOutcome = (bind: BindOutcome | undefined): HostOutcome | undefined => {
  switch (bind?.kind) {
    case undefined:
    case "success":
      return undefined;
    case "EADDRINUSE":
      return "occupied";
    case "EACCES":
      return "permission-denied";
    case "other-error":
      return "unknown";
    default:
      return assertNever(bind);
  }
};

const engineOutcome = (verdict: EngineVerdict | undefined): HostOutcome | undefined => {
  switch (verdict) {
    case undefined:
      return undefined;
    case "occupied":
      return "occupied";
    case "permission-denied":
      return "permission-denied";
    case "unknown":
      return "unknown";
    default:
      return assertNever(verdict);
  }
};

/**
 * Stamps why each exhausted candidate failed from the raw observed host binds and the engine's
 * verdict map, keeping host `EADDRINUSE`/`EACCES` distinct from an engine refusal.
 */
export const withPortFailureReasons = (
  failure: RouterPortsExhausted,
  input: {
    readonly httpBinds: Readonly<Record<number, BindOutcome>>;
    readonly httpsBinds: Readonly<Record<number, BindOutcome>>;
    readonly verdicts: ReadonlyMap<number, EngineVerdict>;
    readonly guestOccupied?: ReadonlyArray<number>;
  },
): RouterPortsExhausted => {
  const reasons: Array<RouterPortFailure> = [];
  const seen = new Set<string>();
  const guestOccupied = new Set(input.guestOccupied ?? []);
  const add = (
    scheme: "http" | "https",
    ports: ReadonlyArray<number>,
    binds: Readonly<Record<number, BindOutcome>>,
  ) => {
    for (const port of ports) {
      const key = `${scheme}:${String(port)}`;
      if (seen.has(key) || reasons.length >= 64) continue;
      seen.add(key);
      const observedHostBind = hostOutcome(binds[port]);
      const guestRefused = guestOccupied.has(port);
      const hostBind = guestRefused && observedHostBind === "occupied" ? undefined : observedHostBind;
      const engineVerdict =
        engineOutcome(input.verdicts.get(port)) ?? (guestRefused ? "occupied" : undefined);
      const reason = engineVerdict !== undefined ? "engine-refused" : (hostBind ?? "unknown");
      reasons.push({
        port,
        scheme,
        reason,
        ...(hostBind === undefined ? {} : { hostBind }),
        ...(engineVerdict === undefined ? {} : { engineVerdict }),
      });
    }
  };
  switch (failure.exhausted) {
    case "http":
      add("http", failure.httpTried, input.httpBinds);
      break;
    case "https":
      add("https", failure.httpsTried, input.httpsBinds);
      break;
    case "both":
      add("http", failure.httpTried, input.httpBinds);
      add("https", failure.httpsTried, input.httpsBinds);
      break;
    default:
      assertNever(failure.exhausted);
  }
  return new RouterPortsExhausted({
    message: failure.message,
    proxyId: failure.proxyId,
    bindAddress: failure.bindAddress,
    httpTried: [...failure.httpTried],
    httpsTried: [...failure.httpsTried],
    exhausted: failure.exhausted,
    ...(failure.holders === undefined ? {} : { holders: failure.holders }),
    portReasons: reasons,
    remediation: failure.remediation,
  });
};
