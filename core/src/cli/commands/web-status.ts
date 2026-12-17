import type { BrowserStatus } from "@lando/container-runtime/http-status-page";
import type { InfoObservations } from "@lando/engine/operations/info";
import { activeHostHttpUrls } from "@lando/engine/operations/service-connections";
import type { InfoAppService, StartAppResult } from "@lando/sdk/app";
import { type CheckResult, DomainName, type ServiceState, type StartedService } from "@lando/sdk/schema";
import { REDACTED, type Redactor } from "@lando/sdk/secrets";
import { Schema } from "effect";

interface StatusContext {
  readonly selected: boolean;
  readonly capturedAt: string;
  /** The invocation's `secrets` redactor, so registered and environment secrets are filtered too. */
  readonly redactor: Redactor;
}

const displayName = (name: string, { redactor }: StatusContext) =>
  /[/\\\p{Cc}]/u.test(name) ? REDACTED : redactor.redactString(name);

// The states whose host addresses Lando reports as active; any other state's URL is stale or unproven.
const serving = {
  ready: true,
  running: true,
  healthy: true,
  unhealthy: true,
  starting: false,
  restarting: false,
  stopped: false,
  completed: false,
  paused: false,
  error: false,
  unknown: false,
} as const satisfies Record<ServiceState, boolean>;

const isDomain = Schema.is(DomainName);
const serviceUrls = (
  service: Pick<StartedService, "parked" | "connections" | "routes">,
  state: ServiceState,
  { redactor }: StatusContext,
) => {
  if (service.parked || !serving[state]) return [];
  return activeHostHttpUrls(service).filter((url) => {
    const parsed = URL.parse(url);
    if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;
    if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") return false;
    if (!parsed.hostname.startsWith("[") && !isDomain(parsed.hostname)) return false;
    // Only a canonical origin: userinfo, a query, a fragment or any path (published route prefixes
    // included) can carry a token, and the bare origin may serve something else, so drop the address.
    if (url !== parsed.origin && url !== `${parsed.origin}/`) return false;
    return redactor.redactString(url) === url;
  });
};

const runtimeLabels = {
  ready: "Running",
  running: "Running",
  starting: "Starting",
  restarting: "Restarting",
  healthy: "Healthy",
  unhealthy: "Unhealthy",
  stopped: "Stopped",
  completed: "Completed",
  paused: "Paused",
  error: "Error",
  unknown: "Unknown",
} as const satisfies Record<ServiceState, string>;

const runtimeLabel = (state: ServiceState, { parked }: Pick<StartedService, "parked">, exited = false) => {
  if (parked) return "Parked";
  return state === "stopped" && !exited ? "Not running" : runtimeLabels[state];
};

const needsAttention = (state: ServiceState) =>
  state === "unhealthy" || state === "restarting" || state === "error";

const verdicts = {
  ready: "Passed",
  expected: "Expected",
  "app-error": "App error",
  "service-error": "Web server error",
  "lando-error": "Unreachable",
} as const satisfies Record<CheckResult["verdict"], string>;

const causes = {
  dns: "DNS",
  connection: "Connection failed",
  proxy: "Proxy",
  tls: "TLS",
  timeout: "Timed out",
  upstream: "Upstream unavailable",
  "no-route": "No route",
} as const satisfies Record<NonNullable<CheckResult["cause"]>, string>;

const checkLabel = ({ verdict, statusCode, cause }: CheckResult) =>
  [
    verdicts[verdict],
    ...(statusCode === undefined ? [] : [`HTTP ${statusCode}`]),
    ...(cause === undefined ? [] : [causes[cause]]),
  ].join(" · ");

export const statusFromStart = (result: StartAppResult, context: StatusContext) => {
  const { selected, capturedAt } = context;
  const { servicesStarted, checks = [], servicesStayedDown = [], servicesRemoved = [] } = result;
  const attention =
    servicesStarted.some(({ state }) => needsAttention(state) || state === "stopped" || state === "paused") ||
    checks.some(({ verdict }) => verdict !== "ready" && verdict !== "expected");
  // A successful HTTP scan or a running process is not a lifecycle readiness verdict.
  const ready =
    !selected &&
    servicesStayedDown.length === 0 &&
    servicesStarted.some(({ state }) => state === "ready") &&
    servicesStarted.every(({ state, parked }) => !parked && (state === "ready" || state === "completed")) &&
    checks.every(({ verdict }) => verdict === "ready");
  const unknown = servicesStarted.length === 0 || servicesStarted.some(({ state }) => state === "unknown");
  return {
    kind: attention ? "attention" : unknown ? "unknown" : ready ? "ready" : "started",
    app: displayName(result.app, context),
    capturedAt,
    selected,
    services: [
      ...servicesStarted.map((service) => ({
        name: displayName(service.name, context),
        // Start's stopped covers any container it did not see running, not only an observed exit.
        state: runtimeLabel(service.state, service),
        ...(!service.parked && service.state === "ready" ? { readiness: "Ready" } : {}),
        urls: serviceUrls(service, service.state, context),
        checks: checks.filter((check) => check.service === service.name).map(checkLabel),
      })),
      ...servicesStayedDown.map((name) => ({
        name: displayName(name, context),
        state: "Stayed down",
        urls: [],
        checks: [],
      })),
      ...servicesRemoved.map((name) => ({
        name: displayName(name, context),
        state: "Removed",
        urls: [],
        checks: [],
      })),
    ],
  } as const satisfies BrowserStatus;
};

const healthLabels = {
  starting: runtimeLabels.starting,
  healthy: runtimeLabels.healthy,
  unhealthy: runtimeLabels.unhealthy,
  "not-monitored": "Not monitored",
  unknown: "Not observed",
} as const satisfies Record<NonNullable<InfoAppService["health"]>["state"], string>;

const readinessLabels = {
  disabled: "Disabled",
  "not-configured": "Not configured",
  "not-observed": "Not observed",
} as const satisfies Record<NonNullable<InfoAppService["readiness"]>["state"], string>;

export const statusFromInfo = ({ result, exited }: InfoObservations, context: StatusContext) => {
  const { selected, capturedAt } = context;
  const { services, appliedStateIssue } = result;
  // Info's stopped also covers absent, created, dead and removing containers; only an exit
  // the same inspection observed shows the service was stopped.
  const observedStopped = (service: InfoAppService) =>
    service.status === "stopped" && exited.has(service.service);
  const unknown =
    appliedStateIssue !== undefined ||
    services.every((row) => row.status === "unknown" || (row.status === "stopped" && !observedStopped(row)));
  const attention = services.some((row) => needsAttention(row.status) || row.health?.state === "unhealthy");
  const stopped = !selected && services.every(observedStopped);
  return {
    kind: unknown ? "unknown" : attention ? "attention" : stopped ? "stopped" : "observed",
    app: displayName(result.app, context),
    capturedAt,
    selected,
    services: services.map((service) => {
      const state = runtimeLabel(service.status, service, observedStopped(service));
      return {
        name: displayName(service.service, context),
        state: service.removedFromLandofile ? `${state} · Removed from Landofile` : state,
        ...(service.health === undefined ? {} : { health: healthLabels[service.health.state] }),
        ...(service.readiness === undefined ? {} : { readiness: readinessLabels[service.readiness.state] }),
        urls: serviceUrls(service, service.status, context),
        checks: [],
      };
    }),
  } as const satisfies BrowserStatus;
};
