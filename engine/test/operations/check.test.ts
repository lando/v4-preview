import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AppNotRunningError, CheckNotFoundError, ScannerError } from "@lando/sdk/errors";
import {
  type AppliedAppPlan,
  ServiceName,
  type ServicePlan,
  type ServiceRunObservation,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type ScanVerdict,
  type ServiceRuntimeInfo,
  UrlScanner,
  type UrlScannerShape,
} from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Option, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { type CheckAppOptions, checkApp } from "../../src/operations/check.ts";
import { checkScanTreeId } from "../../src/operations/start-progress.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const api: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("api"),
  endpoints: [
    { kind: "published", port: 3000, protocol: "http", name: "http", publication: { hostPort: 4000 } },
  ],
});
const applied: AppliedAppPlan = appliedPlanRecord({
  ...plan,
  services: { [web.name]: web, [api.name]: api },
});
const webId = "http:web:http://localhost:3000/";
const apiId = "http:api:http://localhost:4000/";

type Status = ServiceRunObservation["status"];

const runtime = (service: ServiceName, status: Status, exitCode = 1, parked = false): ServiceRuntimeInfo => ({
  app: applied.id,
  service,
  providerId: applied.provider,
  ...(status === "exited"
    ? { status, exitCode }
    : status === "running" && parked
      ? { status, parked: true as const }
      : { status }),
  publications: {
    status: "present",
    bindings: [
      {
        port: 3000,
        transport: "tcp",
        bindAddress: "127.0.0.1",
        hostPort: service === api.name ? 4000 : 3000,
      },
    ],
  },
});

/** A scanner that answers every URL with one verdict and records what it probed. */
const answering = (verdict: ScanVerdict = "ready") => {
  const scanned: string[] = [];
  const scanner: UrlScannerShape = {
    id: "test",
    scan: (appId, options) =>
      Effect.sync(() => {
        scanned.push(...options.urls.map(({ url }) => url));
        return {
          appId,
          endpoints: options.urls.map(({ service, url }) => ({
            service,
            url,
            verdict,
            reachable: verdict !== "lando-error",
            ...(verdict === "lando-error" ? { detail: "connection refused" } : { statusCode: 200 }),
          })),
        };
      }),
  };
  return { scanned, scanner };
};

/**
 * Runs `lando check` from the app root against a provider that dies on any lifecycle mutation, so
 * a check that applies, builds, or stops anything fails the test.
 */
const runCheck = (input: {
  readonly statuses?: Partial<Record<string, Status>>;
  readonly exitCodes?: Partial<Record<string, number>>;
  readonly parked?: ReadonlyArray<string>;
  readonly appliedPlan?: AppliedAppPlan | undefined;
  readonly scanner?: UrlScannerShape | undefined;
  readonly options?: CheckAppOptions;
  readonly redaction?: ReturnType<typeof makeRedactionService>;
}) => {
  const appliedPlan = "appliedPlan" in input ? input.appliedPlan : applied;
  let inspected = 0;
  let listenerReads = 0;
  const harness = makeHarness({
    // The desired Landofile names another app with one service; check must not read it.
    plannedApp: { ...plan, name: "desired-name", services: { [web.name]: web } },
    resolveAppliedPlan: () => Effect.succeed(appliedPlan),
    apply: () => Effect.die("lando check must not apply"),
    destroyEffect: Effect.die("lando check must not bring anything down"),
    onBuild: () => {
      throw new Error("lando check must not build");
    },
    onStop: () => {
      throw new Error("lando check must not stop a service");
    },
    inspect: ({ service }) =>
      Effect.sync(() => {
        inspected++;
        return runtime(
          service,
          input.statuses?.[service] ?? "running",
          input.exitCodes?.[service],
          input.parked?.includes(service) === true,
        );
      }),
    providerOverrides: {
      execStream: () => {
        listenerReads++;
        return Stream.empty;
      },
    },
  });
  const operation = withResolvedCwd(plan.root, checkApp(input.options)).pipe(
    Effect.provideService(AppPlanner, { plan: () => Effect.die("lando check must not plan") }),
    (effect) =>
      input.scanner === undefined ? effect : effect.pipe(Effect.provideService(UrlScanner, input.scanner)),
    (effect) =>
      input.redaction === undefined
        ? effect
        : effect.pipe(Effect.provideService(RedactionService, input.redaction)),
    Effect.provide(harness.layer),
  );
  return {
    harness,
    exit: () => Effect.runPromiseExit(operation),
    counts: () => ({ inspected, listenerReads }),
  };
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failure)) throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
  return failure.value;
};

const successOf = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected success: ${Cause.pretty(exit.cause)}`);
  return exit.value;
};

test("an app Lando never started fails as not started without reading the provider", async () => {
  // Given no applied state for the app.
  const { scanner, scanned } = answering();
  const run = runCheck({ appliedPlan: undefined, scanner });
  // When its URLs are checked.
  const error = failureOf(await run.exit());
  // Then the user is told to start it, and nothing was inspected or probed.
  expect(error).toBeInstanceOf(AppNotRunningError);
  expect(error).toMatchObject({ reason: "not-started", app: "desired-name" });
  expect(error.remediation).toContain("lando start");
  expect(run.counts().inspected).toBe(0);
  expect(scanned).toEqual([]);
});

test("an app whose services are all down fails as stopped without probing", async () => {
  // Given an applied app whose containers have exited or are gone.
  const { scanner, scanned } = answering();
  const run = runCheck({ statuses: { web: "exited", api: "absent" }, scanner });
  // When its URLs are checked.
  const error = failureOf(await run.exit());
  // Then it is reported stopped with start advice.
  expect(error).toBeInstanceOf(AppNotRunningError);
  expect(error).toMatchObject({ reason: "stopped", app: applied.name });
  expect(error.remediation).toContain("lando start");
  expect(scanned).toEqual([]);
});

test("a service whose state is unknown counts as live, not stopped", async () => {
  // Given services the provider cannot classify.
  const { scanner } = answering();
  const run = runCheck({ statuses: { web: "unknown", api: "unknown" }, scanner });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then the app is not called stopped; it simply has no live address to check.
  expect(result).toEqual({ app: applied.name, checks: [] });
});

test("checks the addresses Lando last applied, under the check tree", async () => {
  // Given a running applied app with two HTTP services and a desired Landofile that differs.
  const { scanner, scanned } = answering();
  const run = runCheck({ scanner });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then the applied app's name and both services' URLs come back, keyed by check id.
  expect(result.app).toBe(applied.name);
  expect(result.checks.map(({ id, verdict }) => ({ id, verdict }))).toEqual([
    { id: webId, verdict: "ready" },
    { id: apiId, verdict: "ready" },
  ]);
  expect(scanned).toEqual(["http://localhost:3000/", "http://localhost:4000/"]);
  const trees = byTag(run.harness.events, "task.tree.start");
  expect(trees.map(({ parentId }) => parentId)).toEqual([checkScanTreeId(applied.id)]);
  expect(trees[0]?.children.map(({ id }) => id)).toEqual([
    `${checkScanTreeId(applied.id)}:${webId}`,
    `${checkScanTreeId(applied.id)}:${apiId}`,
  ]);
});

test("--only probes exactly the named check", async () => {
  // Given a running app with two checks.
  const { scanner, scanned } = answering();
  const run = runCheck({ scanner, options: { only: [apiId] } });
  // When only api's check is requested.
  const result = successOf(await run.exit());
  // Then only that URL is probed and reported.
  expect(scanned).toEqual(["http://localhost:4000/"]);
  expect(result.checks.map(({ id }) => id)).toEqual([apiId]);
});

test("--only with an unknown id fails before any probe or listener read", async () => {
  // Given a running app with two checks.
  const { scanner, scanned } = answering();
  const run = runCheck({
    scanner,
    options: { only: [webId, "http:nope:http://nope/", "http:nope:http://nope/"] },
  });
  // When one requested id matches nothing.
  const error = failureOf(await run.exit());
  // Then the unknown id is named once beside every available id, and nothing was requested.
  expect(error).toBeInstanceOf(CheckNotFoundError);
  expect(error).toMatchObject({ ids: ["http:nope:http://nope/"], available: [webId, apiId] });
  expect(error.message).toContain(apiId);
  expect(scanned).toEqual([]);
  expect(run.counts().listenerReads).toBe(0);
});

test.each([apiId, `2:${apiId}`])("--only reports a stopped service for %s", async (id) => {
  // Given api is down while web runs.
  const { scanner } = answering();
  const run = runCheck({ statuses: { api: "exited" }, scanner, options: { only: [id] } });
  // When api's check is requested.
  const error = failureOf(await run.exit());
  // Then the error explains why that check is missing.
  expect(error).toBeInstanceOf(CheckNotFoundError);
  expect(error).toMatchObject({ ids: [id], available: [webId] });
  expect(error.message).toContain("api is not running");
  expect(error.remediation).toContain("lando start");
});

test("a partly running app checks its live addresses and lists the services that are down", async () => {
  // Given api is down while web runs.
  const { scanner, scanned } = answering();
  const run = runCheck({ statuses: { api: "exited" }, scanner });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then web is checked and api is reported down.
  expect(scanned).toEqual(["http://localhost:3000/"]);
  expect(result).toMatchObject({ checks: [{ id: webId }], servicesDown: ["api"] });
});

test("a parked service is not checked: its own process is not running", async () => {
  // Given api runs parked while web runs normally.
  const { scanner, scanned } = answering();
  const run = runCheck({ parked: ["api"], scanner });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then only web is probed and api is not called down.
  expect(scanned).toEqual(["http://localhost:3000/"]);
  expect(result).toEqual({ app: applied.name, checks: [expect.objectContaining({ id: webId })] });
});

test("--only naming a parked service's check says the service is parked", async () => {
  // Given api runs parked.
  const { scanner } = answering();
  const run = runCheck({ parked: ["api"], scanner, options: { only: [apiId] } });
  // When api's check is requested.
  const error = failureOf(await run.exit());
  // Then the error explains why that check is missing and how to run api's own process.
  expect(error).toBeInstanceOf(CheckNotFoundError);
  expect(error).toMatchObject({ ids: [apiId], available: [webId] });
  expect(error.message).toContain("api is parked");
  expect(error.remediation).toContain("Run `lando start` to run the parked services' own processes");
});

/** web waits on api, a one-shot job, so api reads `completed` once it has exited successfully. */
const oneShot = appliedPlanRecord({
  ...applied,
  services: {
    [web.name]: {
      ...web,
      dependsOn: [{ service: api.name, condition: "service_completed_successfully", required: true }],
    },
    [api.name]: api,
  },
});

test("a stopped app whose one-shot job completed earlier fails as stopped without probing", async () => {
  // Given web has exited and api completed before the app was stopped.
  const { scanner, scanned } = answering();
  const run = runCheck({
    appliedPlan: oneShot,
    statuses: { web: "exited", api: "exited" },
    exitCodes: { api: 0 },
    scanner,
  });
  // When its URLs are checked.
  const error = failureOf(await run.exit());
  // Then the completed job does not make the app look running.
  expect(error).toBeInstanceOf(AppNotRunningError);
  expect(error).toMatchObject({ reason: "stopped", app: applied.name });
  expect(scanned).toEqual([]);
});

test("a running app with a completed one-shot job is checked and the job is not listed down", async () => {
  // Given web runs and api completed.
  const { scanner, scanned } = answering();
  const run = runCheck({
    appliedPlan: oneShot,
    statuses: { api: "exited" },
    exitCodes: { api: 0 },
    scanner,
  });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then web is checked and nothing is reported down.
  expect(scanned).toEqual(["http://localhost:3000/"]);
  expect(result).toEqual({ app: applied.name, checks: [expect.objectContaining({ id: webId })] });
});

test.each<{ readonly disabled: readonly string[]; readonly ids: string[] }>([
  { disabled: ["web"], ids: [apiId] },
  { disabled: ["web", "api"], ids: [] },
])("services with scanner: false have no check ($disabled)", async ({ disabled, ids }) => {
  // Given some services opted out of scanning.
  const off = { enabled: false, path: "/", okCodes: [], retries: 0, timeoutMs: 1000 };
  const optedOut = {
    ...applied,
    services: Object.fromEntries(
      Object.entries(applied.services).map(([name, service]) => [
        name,
        disabled.includes(name) ? { ...service, scanner: off } : service,
      ]),
    ),
  };
  const { scanner } = answering();
  const run = runCheck({ appliedPlan: optedOut, scanner });
  // When its URLs are checked.
  const result = successOf(await run.exit());
  // Then only the scanned services report checks.
  expect(result.checks.map(({ id }) => id)).toEqual(ids);
});

test.each([
  { verdict: "lando-error", warnings: 1 },
  { verdict: "service-error", warnings: 0 },
] as const)(
  "a $verdict check succeeds with $warnings unreachable warning(s)",
  async ({ verdict, warnings }) => {
    // Given a scanner that answers every URL with one verdict.
    const { scanner } = answering(verdict);
    const run = runCheck({ scanner, options: { only: [webId] } });
    // When the check runs.
    const result = successOf(await run.exit());
    // Then the verdict is result data, and only a Lando-side failure warns.
    expect(result.checks.map((check) => check.verdict)).toEqual([verdict]);
    expect(
      byTag(run.harness.events, "message.warn").filter(({ code }) => code === "LANDO_URL_UNREACHABLE"),
    ).toHaveLength(warnings);
  },
);

test("fails with ScannerError when no URL scanner is installed", async () => {
  // Given a running app and no UrlScanner in context.
  const run = runCheck({});
  // When its URLs are checked.
  const error = failureOf(await run.exit());
  // Then the missing scanner is the error, not an empty result.
  expect(error).toBeInstanceOf(ScannerError);
});

test("--only rejects an ambiguous masked id before probing and offers individually usable ids", async () => {
  const redaction = makeRedactionService();
  await Effect.runPromise(redaction.registerValues([webId, apiId]));
  const { scanner, scanned } = answering();
  const run = (id: string) => runCheck({ scanner, redaction, options: { only: [id] } });
  const ambiguous = run("[redacted]");
  const error = failureOf(await ambiguous.exit());
  expect(error).toBeInstanceOf(CheckNotFoundError);
  expect(error).toMatchObject({ available: ["1:[redacted]", "2:[redacted]"] });
  expect(scanned).toEqual([]);
  expect(ambiguous.counts().listenerReads).toBe(0);
  const selected = successOf(await run("2:[redacted]").exit());
  expect(selected.checks.map(({ id }) => id)).toEqual(["2:[redacted]"]);
  expect(scanned).toEqual(["http://localhost:4000/"]);
});
