import { describe, expect, test } from "bun:test";
import { ConfigService, PathsService, RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type GlobalConfig, ProviderId } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import {
  type DoctorCheckContractHarness,
  DoctorCheckError,
  type DoctorCheckIssue,
  type DoctorCheckResult,
  makeTestRuntimeProviderRegistry,
  runDoctorCheckContractSuite,
} from "@lando/sdk/test";
import { type Context, Effect, Layer } from "effect";

import { doctor } from "../../src/cli/commands/doctor.ts";
import type { DoctorFinding } from "../../src/cli/commands/doctor-contract.ts";

/**
 * DoctorCheck built-in invocation.
 *
 * Core ships built-in checks for app config and selected-provider basics.
 * Rather than fabricate a standalone `DoctorCheckShape`, this file adapts the
 * real `doctor()` command's `selected-provider` check (run against
 * `TestRuntimeProvider`) into the published `DoctorCheckContractHarness` shape,
 * so the layer-coverage gate has a built-in invocation that exercises the
 * actual shipped diagnostic rather than a mock.
 *
 * The core `DoctorCheck` severity vocabulary (`info` | `warn` | `error`) is
 * mapped to the SDK contract vocabulary (`info` | `warning` | `error`) and the
 * core `DoctorSolution.kind` (`automatic` | `manual`) maps directly to the SDK
 * `solutionKind`. A check with no remediation reports no issues (a healthy run).
 */

const buildRegistry = (provider: RuntimeProviderShape) =>
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make(provider.id)]),
    select: () => Effect.succeed(provider),
  });

const buildConfigService = (): Context.Service.Shape<typeof ConfigService> => {
  const config: GlobalConfig = {
    defaultProviderId: ProviderId.make("lando"),
    telemetry: { enabled: false },
  } as GlobalConfig;
  const load = Effect.succeed(config);
  return ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
};

const buildLayers = (
  provider: RuntimeProviderShape,
): Layer.Layer<ConfigService | PathsService | RuntimeProviderRegistry> =>
  Layer.mergeAll(
    Layer.succeed(RuntimeProviderRegistry, buildRegistry(provider)),
    Layer.succeed(ConfigService, ConfigService.of(buildConfigService())),
    Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} })),
  );

const mapSeverity = (severity: DoctorFinding["severity"]): DoctorCheckIssue["severity"] =>
  severity === "warn" ? "warning" : severity;

/**
 * Adapt a core `selected-provider` `DoctorCheck` into the SDK contract's
 * `DoctorCheckResult`. A check with no solutions is healthy (no issues).
 */
const toDoctorCheckResult = (check: DoctorFinding): DoctorCheckResult => ({
  id: check.name,
  issues: check.solutions.map(
    (solution): DoctorCheckIssue => ({
      severity: mapSeverity(check.severity),
      context: Object.fromEntries(
        Object.entries(check.context).map(([key, value]) => [
          key,
          typeof value === "string" ? value : value.join(", "),
        ]),
      ),
      solutionKind: solution.kind,
      solution: solution.description,
      ...(solution.command === undefined ? {} : { command: solution.command }),
    }),
  ),
});

/**
 * Run the real `doctor()` command against the given provider and project its
 * `selected-provider` check into the SDK contract's check shape. The `fix`
 * argument is accepted to satisfy the harness; `doctor()` itself is read-only
 * (it never mutates host state to produce the selected-provider diagnosis).
 */
const selectedProviderCheck = (provider: RuntimeProviderShape) => ({
  id: "selected-provider",
  run: (_input: { readonly fix: boolean }) =>
    doctor()
      .pipe(Effect.provide(buildLayers(provider)))
      .pipe(
        Effect.map((result) => {
          const check = result.checks.find((candidate) => candidate.name === "selected-provider");
          if (check === undefined) {
            return { id: "selected-provider", issues: [] } satisfies DoctorCheckResult;
          }
          return toDoctorCheckResult(check);
        }),
        Effect.mapError(
          (cause) =>
            new DoctorCheckError({
              message: "selected-provider doctor check failed",
              check: "selected-provider",
              cause,
            }),
        ),
      ),
});

const runningProvider: RuntimeProviderShape = {
  ...TestRuntimeProvider,
  id: "lando",
  getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
};

const idleProvider: RuntimeProviderShape = {
  ...TestRuntimeProvider,
  id: "lando",
  getStatus: Effect.succeed({ state: "idle" as const }),
};

const UNREACHABLE_REMEDIATION = "Run `lando poweroff`, then rerun the command to relaunch the runtime.";

const unreachableProvider: RuntimeProviderShape = {
  ...TestRuntimeProvider,
  id: "lando",
  getStatus: Effect.fail(
    new ProviderUnavailableError({
      providerId: "lando",
      operation: "getStatus",
      message: "The runtime service is running but its API does not answer.",
      remediation: UNREACHABLE_REMEDIATION,
    }),
  ),
};

describe("DoctorCheck contract — built-in selected-provider check", () => {
  test("a healthy selected-provider run passes the contract (no issues)", async () => {
    const harness: DoctorCheckContractHarness = {
      name: "selected-provider (running)",
      check: selectedProviderCheck(runningProvider),
    };
    const exit = await Effect.runPromiseExit(runDoctorCheckContractSuite(harness));
    if (exit._tag === "Failure") {
      throw new Error(`Contract failure: ${JSON.stringify(exit.cause, null, 2)}`);
    }
    expect(exit._tag).toBe("Success");
  });

  test("an idle provider that starts on demand passes the contract (no issues)", async () => {
    const harness: DoctorCheckContractHarness = {
      name: "selected-provider (idle)",
      check: selectedProviderCheck(idleProvider),
    };
    const exit = await Effect.runPromiseExit(runDoctorCheckContractSuite(harness));
    if (exit._tag === "Failure") {
      throw new Error(`Contract failure: ${JSON.stringify(exit.cause, null, 2)}`);
    }
    expect(exit._tag).toBe("Success");
  });

  test("an unreachable provider reports an error with the failure's own manual remediation", async () => {
    const harness: DoctorCheckContractHarness = {
      name: "selected-provider (unreachable)",
      check: selectedProviderCheck(unreachableProvider),
      expectedIssue: { severity: "error", contextKey: "platform", solutionKind: "manual" },
    };
    const exit = await Effect.runPromiseExit(runDoctorCheckContractSuite(harness));
    if (exit._tag === "Failure") {
      throw new Error(`Contract failure: ${JSON.stringify(exit.cause, null, 2)}`);
    }
    expect(exit._tag).toBe("Success");
  });

  test("the selected-provider check is read-only by default", async () => {
    // `doctor()` produces the selected-provider diagnosis without executing any
    // remediation; a default run reports the same issues twice (deterministic,
    // no mutation between runs).
    const check = selectedProviderCheck(unreachableProvider);
    const first = await Effect.runPromise(check.run({ fix: false }));
    const second = await Effect.runPromise(check.run({ fix: false }));
    expect(second).toEqual(first);
    expect(first.issues[0]?.solutionKind).toBe("manual");
    expect(first.issues[0]?.solution).toBe(UNREACHABLE_REMEDIATION);
  });
});
