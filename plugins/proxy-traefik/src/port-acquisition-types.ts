import type { PortNumber, RouterFallbackReason } from "@lando/sdk/schema";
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
