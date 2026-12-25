import type { RouterPortSelection, RouterSchemeSelection } from "@lando/sdk/schema";
import type { AcquisitionState } from "./port-acquisition-record.ts";

const schemeSelection = (
  port: number,
  preferredPort: number,
  reason: RouterSchemeSelection["fallbackReason"],
  refusedBy?: RouterSchemeSelection["refusedBy"],
): RouterSchemeSelection =>
  port === preferredPort
    ? { port, preferredPort }
    : {
        port,
        preferredPort,
        fallbackReason: reason ?? "unknown",
        ...(refusedBy === undefined && (reason === undefined || reason === "retained")
          ? {}
          : { refusedBy: refusedBy ?? "host" }),
      };

export const portSelectionFromState = (
  state: AcquisitionState | undefined,
): RouterPortSelection | undefined => {
  if (state === undefined) return undefined;
  const { fingerprint, mode, httpPort, httpsPort, fallbackReasons } = state;
  const [preferredHttp] = fingerprint.http;
  const [preferredHttps] = fingerprint.https;
  if (preferredHttp === undefined || preferredHttps === undefined) return undefined;

  // Lando needs its port helper only because the host refused the privileged bind.
  const helperReason = mode === "needs-helper" ? "permission-denied" : undefined;
  return {
    mode: mode === "socket-helper" ? "helper" : mode,
    bindAddress: fingerprint.bindAddress,
    http: schemeSelection(
      httpPort,
      preferredHttp,
      fallbackReasons?.http ?? helperReason,
      state.refusedBy?.http,
    ),
    https: schemeSelection(
      httpsPort,
      preferredHttps,
      fallbackReasons?.https ?? helperReason,
      state.refusedBy?.https,
    ),
  };
};
