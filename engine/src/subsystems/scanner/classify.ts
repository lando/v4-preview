import type { TransportFailure } from "@lando/http-client/transport-failure";
import type { Redactor } from "@lando/sdk/secrets";
import type { ScanFailureCause, ScanVerdict } from "@lando/sdk/services";

export type AttemptStatus =
  | {
      readonly _tag: "response";
      readonly status: number;
      readonly routerMarker?: string;
      readonly location?: string;
    }
  | { readonly _tag: "transport"; readonly message: string; readonly failure: TransportFailure }
  | { readonly _tag: "timeout" };

export interface ScanClassification {
  readonly verdict: ScanVerdict;
  readonly detail?: string;
  /** Redacted next step the user can take, such as starting an idle service's server. */
  readonly next?: string;
  readonly cause?: ScanFailureCause;
  readonly trustKind?: TransportFailure["trustKind"];
}

interface ScanContext {
  readonly url: string;
  readonly idlePort?: number;
  readonly publishedOrigins?: readonly string[];
  readonly redactor: Redactor;
}

const redirect = (status: number, location: string, context: ScanContext): ScanClassification => {
  if (location.trim() === "") return { verdict: "app-error" };
  const from = URL.parse(context.url);
  if (from === null) return { verdict: "app-error" };
  const to = URL.parse(location, from.href);
  if (to === null) return { verdict: "app-error" };
  if (to.protocol !== "http:" && to.protocol !== "https:") {
    return { verdict: "app-error", detail: `${status} redirects to a non-HTTP URL` };
  }
  if (to.origin === from.origin) {
    const path = context.redactor.redactString(`${to.pathname}${to.search}${to.hash}`);
    return { verdict: "ready", detail: `${status} → ${path}` };
  }
  const target = context.redactor.redactString(to.href);
  if (to.hostname !== from.hostname) {
    return { verdict: "app-error", detail: `${status} redirects to another host: ${target}` };
  }
  if (
    from.protocol === "http:" &&
    to.protocol === "https:" &&
    context.publishedOrigins?.includes(to.origin)
  ) {
    return { verdict: "ready", detail: `${status} → ${target}` };
  }
  const effectivePort = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");
  const difference =
    to.protocol === from.protocol
      ? "port"
      : effectivePort(to) === effectivePort(from)
        ? "scheme"
        : "scheme and port";
  const origin = context.redactor.redactString(from.origin);
  return {
    verdict: "app-error",
    detail: `${status} redirects to ${target} with a different ${difference}; configure your app's base URL to match ${origin}`,
  };
};

const trustCause = (kind: TransportFailure["trustKind"]): ScanFailureCause | undefined => {
  switch (kind) {
    case "missing-custom-ca":
    case "certificate-invalid":
    case "tls-interception":
      return "tls";
    case "proxy-authentication":
    case "proxy-tunnel-refused":
      return "proxy";
    case "blocked-endpoint":
      // A blocked path does not identify a proxy; the trust kind carries the remedy instead.
      return undefined;
    case undefined:
      return undefined;
  }
};

const transportCause = (failure: TransportFailure): ScanFailureCause | undefined => {
  switch (failure.reason) {
    case "host-not-found":
    case "dns-temporary":
      return "dns";
    case "connection-refused":
    case "connection-reset":
    case "network-unreachable":
      return "connection";
    case "tls-handshake":
      return "tls";
    case "timeout":
      return "timeout";
    case "trust":
      return trustCause(failure.trustKind);
    case "redirect":
    case "transport":
      return undefined;
    default:
      return failure.reason satisfies never;
  }
};

export const routerMarkerCause = (marker: string | undefined): ScanFailureCause | undefined => {
  switch (marker) {
    case "upstream-unreachable":
      return "upstream";
    case "no-route":
      return "no-route";
    default:
      return undefined;
  }
};

const scanFailureCause = (observation: AttemptStatus, verdict: ScanVerdict): ScanFailureCause | undefined => {
  if (verdict !== "lando-error") return undefined;
  switch (observation._tag) {
    case "transport":
      return transportCause(observation.failure);
    case "timeout":
      return "timeout";
    case "response":
      return routerMarkerCause(observation.routerMarker);
  }
};

const trustKindOf = (observation: AttemptStatus): TransportFailure["trustKind"] =>
  observation._tag === "transport" && observation.failure.reason === "trust"
    ? observation.failure.trustKind
    : undefined;

const classifyVerdict = (
  observation: AttemptStatus,
  okCodes: readonly number[],
  context: ScanContext,
): ScanClassification => {
  const { idlePort } = context;
  const expected = (): ScanClassification => ({
    verdict: "expected",
    detail: `nothing is listening on port ${idlePort} yet`,
    next: "Start your server or set `command:` in your Landofile.",
  });
  switch (observation._tag) {
    case "transport": {
      const host = URL.parse(context.url)?.hostname;
      return idlePort !== undefined &&
        observation.failure.reason === "connection-refused" &&
        (host === "localhost" || host === "127.0.0.1" || host === "[::1]")
        ? expected()
        : { verdict: "lando-error" };
    }
    case "timeout":
      return { verdict: "lando-error" };
    case "response": {
      const { status, routerMarker, location } = observation;
      if (routerMarker === undefined && okCodes.includes(status)) return { verdict: "ready" };
      const gateway = status === 502 || status === 504;
      if (
        idlePort !== undefined &&
        (routerMarker === "upstream-unreachable" || (gateway && routerMarker === undefined))
      ) {
        return expected();
      }
      if (routerMarker !== undefined) return { verdict: "lando-error" };
      if (status >= 200 && status < 300) return { verdict: "ready" };
      if (status >= 300 && status < 400 && location !== undefined) return redirect(status, location, context);
      // A 503 can be maintenance mode; only gateway statuses are service-owned.
      return { verdict: gateway ? "service-error" : "app-error" };
    }
  }
};

export const classify = (
  observation: AttemptStatus,
  okCodes: readonly number[],
  context: ScanContext,
): ScanClassification => {
  const classified = classifyVerdict(observation, okCodes, context);
  const cause = scanFailureCause(observation, classified.verdict);
  // A classified trust failure keeps its kind even when it names no cause, such as a blocked path.
  const trustKind = classified.verdict === "lando-error" ? trustKindOf(observation) : undefined;
  return {
    ...classified,
    ...(cause === undefined ? {} : { cause }),
    ...(trustKind === undefined ? {} : { trustKind }),
  };
};
