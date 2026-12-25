import { basename } from "node:path";
import { AppNotRunningError, CheckNotFoundError, ScannerError } from "@lando/sdk/errors";
import type { CheckAppResult, LoadScopedLandofile, ServiceState } from "@lando/sdk/schema";
import { LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ResolvedAppTarget, loadUserLandofile } from "../landofile/app-resolution.ts";
import { requireOwningEngine, resolveAppPlacement } from "../providers/app-placement.ts";
import { collectObservedConnections, collectPlanObservations } from "./connection-collector.ts";
import { resolveAppliedTarget } from "./info-target.ts";
import { scanSelectedAppUrls } from "./scan-app-urls.ts";
import { checkScanTreeId } from "./start-progress.ts";

export type { CheckAppResult } from "@lando/sdk/schema";

export interface CheckAppOptions {
  /** Check ids to run; every id must name a check the running app has. */
  readonly only?: ReadonlyArray<string>;
}

const START_REMEDIATION = "Run `lando start` to start the app.";

/**
 * Both `servicesDown` and the stopped-app refusal read this, so they never disagree. A completed
 * one-shot is not down: `lando start` would only run it again.
 */
const isDown = (state: ServiceState): boolean => {
  switch (state) {
    case "stopped":
    case "paused":
    case "error":
      return true;
    case "running":
    case "healthy":
    case "ready":
    case "unhealthy":
    case "starting":
    case "restarting":
    case "unknown":
    case "completed":
      return false;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
};

/** The plan Lando last applied for this app, or undefined when it never started. */
const appliedPlanOf = Effect.fnUntraced(function* (target: ResolvedAppTarget | undefined) {
  if (target === undefined) return (yield* resolveAppliedTarget)?.plan;
  return (yield* resolveAppPlacement(target.app, target.plan.provider, undefined, true)).plan;
});

const landofileAppName = (landofile: LoadScopedLandofile): string =>
  landofile.document.name ?? basename(landofile.context.appRoot);

const checkNotFound = (input: {
  readonly unknown: ReadonlyArray<string>;
  readonly available: ReadonlyArray<string>;
  readonly servicesDown: ReadonlyArray<string>;
  readonly servicesParked: ReadonlyArray<string>;
}): CheckNotFoundError => {
  const { unknown, available, servicesDown, servicesParked } = input;
  // A check id names its service first, so a request for a stopped service can say why it is missing.
  const named = (names: ReadonlyArray<string>) =>
    names.filter((name) => unknown.some((id) => id.startsWith(`http:${name}:`)));
  const stopped = named(servicesDown);
  const parked = named(servicesParked);
  const are = (names: ReadonlyArray<string>) => (names.length === 1 ? "is" : "are");
  const why = [
    ...(stopped.length === 0 ? [] : [` ${stopped.join(", ")} ${are(stopped)} not running.`]),
    ...(parked.length === 0
      ? []
      : [
          ` ${parked.join(", ")} ${are(parked)} parked, so ${parked.length === 1 ? "its" : "their"} own process is not running and Lando does not check ${parked.length === 1 ? "it" : "them"}.`,
        ]),
  ].join("");
  const offer =
    available.length === 0
      ? " This app has no checks to run."
      : ` Available checks: ${available.join(", ")}.`;
  // A parked service is already running; `lando start` runs its own process instead.
  const startAdvice = [
    ...(stopped.length === 0 ? [] : ["start the stopped services"]),
    ...(parked.length === 0 ? [] : ["run the parked services' own processes"]),
  ].join(" and ");
  return new CheckNotFoundError({
    message: `No check matches ${unknown.join(", ")}.${why}${offer}`,
    ids: unknown,
    available,
    remediation:
      startAdvice.length === 0
        ? "Pass an id from `available`, or omit `--only`."
        : `Run \`lando start\` to ${startAdvice}, pass an id from \`available\`, or omit \`--only\`.`,
  });
};

/**
 * Reruns the URL checks of a running app without restarting it. It reads the plan Lando last
 * applied and current provider observations; it never plans, builds, applies, or takes the app lock.
 */
export const checkApp = Effect.fn("AppOperation.check")(function* (
  options?: CheckAppOptions,
  target?: ResolvedAppTarget,
) {
  const plan = yield* appliedPlanOf(target);
  if (plan === undefined) {
    // Loading the Landofile keeps a folder with no app on its own not-found error.
    const name = target?.plan.name ?? landofileAppName(yield* loadUserLandofile(yield* LandofileService));
    return yield* Effect.fail(
      new AppNotRunningError({
        message: `${name} has not been started, so it has no URLs to check.`,
        app: name,
        reason: "not-started",
        remediation: START_REMEDIATION,
      }),
    );
  }
  const provider = yield* (yield* RuntimeProviderRegistry).select(plan);
  yield* requireOwningEngine(provider, "user", [plan]);
  const observations = yield* collectPlanObservations(plan, plan, provider);
  const servicesDown = observations.filter((row) => isDown(row.state)).map((row) => row.name);
  const servicesParked = observations.filter((row) => row.runtime.parked === true).map((row) => row.name);
  // A one-shot job still reads `completed` after `lando stop`, so it cannot keep a stopped app
  // looking up; it only stays out of `servicesDown`.
  if (
    servicesDown.length > 0 &&
    observations.every((row) => isDown(row.state) || row.state === "completed")
  ) {
    return yield* Effect.fail(
      new AppNotRunningError({
        message: `${plan.name} is stopped, so it has no URLs to check.`,
        app: plan.name,
        reason: "stopped",
        remediation: START_REMEDIATION,
      }),
    );
  }
  const rows = yield* collectObservedConnections(plan, observations);
  const requested = [...new Set(options?.only ?? [])];
  const checks = yield* scanSelectedAppUrls({
    plan,
    provider,
    services: rows,
    treeId: checkScanTreeId(plan.id),
    select: (available) => {
      if (requested.length === 0) return Effect.succeed(available);
      const unknown = requested.filter((id) => !available.includes(id));
      return unknown.length === 0
        ? Effect.succeed(requested)
        : Effect.fail(checkNotFound({ unknown, available, servicesDown, servicesParked }));
    },
  });
  if (checks === undefined) {
    return yield* Effect.fail(
      new ScannerError({
        message: "No URL scanner is installed, so Lando cannot check this app's URLs.",
        scannerId: "none",
        remediation:
          "Run `lando setup` to install the provider and its URL scanner, then rerun `lando check`.",
      }),
    );
  }
  return {
    app: plan.name,
    checks,
    ...(servicesDown.length === 0 ? {} : { servicesDown }),
  } satisfies CheckAppResult;
});
