import { expect, test } from "bun:test";
import { FailureRoleAnnotation, mergeFailure } from "@lando/sdk/command-result";
import { ProviderUnavailableError, ServiceNotReadyError, ServiceStartError } from "@lando/sdk/errors";
import {
  AppId,
  type AppPlan,
  PortNumber,
  PortablePath,
  type ServiceDataVersion,
  type ServicePlan,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";
import { failureOf } from "../subsystems/healthcheck/support.ts";
import { session, unusedResolver } from "./activation-apply-support.ts";

const appPlan = (
  overrides: Partial<AppPlan> = {},
  service: Partial<Omit<ServicePlan, "nonSqlCreds" | "sqlite">> = {},
): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    routes: [],
    services: { [web.name]: makeServicePlanFixture({ ...web, ...service }) },
    ...overrides,
  });

const activate = (target: AppPlan, apply: (typeof TestRuntimeProvider)["apply"]) =>
  Effect.gen(function* () {
    const { certificates } = yield* prepareServiceCertificates(target);
    const provider = yield* prepareProvider({ ...TestRuntimeProvider, apply });
    return yield* applyActivation({
      provider,
      plan: target,
      certificates,
      reconcile: false,
      environment: session,
    });
  }).pipe(
    Effect.provideService(EnvironmentValueResolver, unusedResolver),
    Effect.provideService(StateStore, makeTestStateStore().service),
    Effect.provide(HostMountPoints.layer),
  );

const startError = (fields: Partial<ConstructorParameters<typeof ServiceStartError>[0]>) =>
  new ServiceStartError({
    providerId: "lando",
    operation: "bringUp.start",
    service: web.name,
    message: "provider-lando container did not reach running state.",
    remediation: "Fix the reported error.",
    ...fields,
  });

const startedAt = "2026-10-10T00:00:00.000Z";

/** The error readiness raises when it, not the provider, is first to see the command stopped. */
const noticedByReadiness = async (target: AppPlan, line: string) => {
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed({
        app: target.id,
        service: web.name,
        providerId: target.provider,
        status: "exited" as const,
        exitCode: 4,
        containerId: "web-container",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(startedAt)),
        publications: { status: "unknown" as const },
      }),
    logs: () => Stream.make({ service: web.name, stream: "stdout" as const, line }),
  };
  return failureOf(
    await Effect.runPromiseExit(waitForServiceReadiness({ provider, plan: target, services: [web.name] })),
  );
};

const dataVersion: ServiceDataVersion = {
  label: "MongoDB",
  target: PortablePath.make("/data/db"),
  refusals: [{ pattern: "Wrong version", direction: "incompatible", hint: "Raise the version first." }],
};
const scratch = { id: AppId.make("scratch-demo"), extensions: { "@lando/core/scratch": {} } };

test.each([
  {
    name: "a user service that can be parked",
    target: appPlan(),
    remediation:
      "Run `lando logs -s web` to diagnose the service and fix it. Then retry `lando start`. To work in the container before its command works, for example to install what it needs, run `lando start -s web --park`.",
  },
  {
    name: "a global service",
    target: appPlan({ id: AppId.make("global") }),
    remediation:
      "Run `lando global:logs -s web` to diagnose the service and fix it. Then retry `lando global:start`.",
  },
  {
    name: "a scratch service",
    target: appPlan(scratch),
    remediation: "Run `lando scratch:logs scratch-demo -s web` to diagnose the service and fix it.",
  },
  {
    name: "a service whose data another version wrote",
    target: appPlan({}, { dataVersion }),
    line: "Wrong version",
    captured: { dataVersionHint: "Raise the version first." },
    finding: { direction: "incompatible", evidence: "server" } as const,
    remediation: expect.stringContaining("Raise the version first."),
  },
  {
    name: "a database service with a rejected login",
    target: appPlan(
      {},
      {
        connection: {
          family: "mssql",
          port: PortNumber.make(1433),
          creds: { user: "sa", password: "fixture-secret", database: "app" },
        },
      },
    ),
    line: "2026-10-10 00:00:00.00 Logon       Login failed for user 'sa'.",
    captured: { databaseClient: "rejected" },
    remediation: expect.stringContaining("guides/services/mssql"),
  },
  {
    name: "a service out of file watches",
    target: appPlan(),
    line: "ENOSPC: System limit for number of file watchers reached",
    captured: { watchLimitExhausted: true },
    remediation: expect.stringContaining("lando doctor --section filesystem-watch"),
  },
])("$name fails the same way whether apply or readiness sees its command stop", async (row) => {
  const { target, line = "boom", captured = {}, finding, remediation } = row;
  const exit = await Effect.runPromiseExit(
    activate(target, () =>
      Effect.fail(
        startError({
          details: { startFailure: { status: "exited", exitCode: 4, since: startedAt, ...captured } },
          logTail: { service: web.name, lines: [line], truncated: false, exitCode: 4 },
          ...(finding === undefined ? {} : { dataVersion: finding }),
        }),
      ),
    ),
  );
  const during = failureOf(exit);
  const after = await noticedByReadiness(target, line);

  expect(during).toBeInstanceOf(ServiceNotReadyError);
  // toMatchObject replaces asymmetrically matched values, so compare the two errors first.
  expect(JSON.parse(JSON.stringify(during))).toEqual(JSON.parse(JSON.stringify(after)));
  expect(during).toMatchObject({
    reason: "not-running",
    service: web.name,
    exitCode: 4,
    state: "exited",
    message: "Service web stopped: its command exited with code 4.",
    remediation,
    logTail: { lines: [line], exitCode: 4 },
  });
});

test("a command that stopped without a reported exit code still says so", async () => {
  const exit = await Effect.runPromiseExit(
    activate(appPlan(), () =>
      Effect.fail(startError({ details: { startFailure: { status: "not-running" } } })),
    ),
  );
  const error = failureOf(exit);
  expect(error).toMatchObject({
    _tag: "ServiceNotReadyError",
    message: "Service web stopped: its command is no longer running.",
  });
  expect(error).not.toHaveProperty("exitCode");
  expect(error).not.toHaveProperty("state");
});

test.each([
  { dependencyExit: { service: "db", gate: "db:healthy", status: "exited", exitCode: 7 } },
  { dependencyUnavailable: { service: "db", gate: "db:healthy", reason: "missing" } },
  { dependencyStopped: { service: "db", gate: "db:healthy" } },
  { status: 500, body: "port is already allocated" },
  undefined,
])("a start failure with details %j passes through unchanged", async (details) => {
  const failure = startError(details === undefined ? {} : { details });
  const exit = await Effect.runPromiseExit(activate(appPlan(), () => Effect.fail(failure)));
  expect(failureOf(exit)).toBe(failure);
});

test("a cleanup failure merged into the crash keeps its role", async () => {
  const cleanup = new ProviderUnavailableError({
    providerId: "lando",
    operation: "logs",
    message: "logs unavailable",
    remediation: "Check the provider.",
  });
  const exit = await Effect.runPromiseExit(
    activate(appPlan(), () =>
      Effect.failCause(
        mergeFailure(
          Cause.fail(startError({ details: { startFailure: { status: "exited", exitCode: 4 } } })),
          Cause.fail(cleanup),
          "cleanup",
        ),
      ),
    ),
  );
  if (!Exit.isFailure(exit)) throw new TypeError("Expected activation failure");
  expect(
    exit.cause.reasons.map((reason) => [
      Cause.isFailReason(reason) ? reason.error._tag : reason._tag,
      Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
    ]),
  ).toEqual([
    ["ServiceNotReadyError", undefined],
    ["ProviderUnavailableError", "cleanup"],
  ]);
});

test("interrupting apply stays an interruption", async () => {
  const entered = Deferred.makeUnsafe<void>();
  const fiber = Effect.runFork(
    activate(appPlan(), () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))),
  );
  await Effect.runPromise(Deferred.await(entered));
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
});
