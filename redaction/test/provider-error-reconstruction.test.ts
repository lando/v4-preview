import { expect, test } from "bun:test";
import { taggedErrorJson } from "@lando/sdk/command-result";
import * as Errors from "@lando/sdk/errors";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { isProviderError, redactProviderError } from "../src/provider-error.ts";
import { createStandaloneRedactor } from "../src/service.ts";

const canary = "authoritative-provider-canary";
const text = { message: canary, remediation: canary };
const base = { ...text, providerId: canary, operation: canary, details: { [canary]: canary }, cause: canary };
const setup = { ...text, providerId: ProviderId.make(canary) };
const errors = [
  new Errors.ProviderUnavailableError(base),
  new Errors.ProviderConfigError(base),
  new Errors.ProviderInternalError(base),
  new Errors.ArtifactBuildError(base),
  new Errors.ProviderCapabilityError({
    ...base,
    capability: canary,
    requiredValue: canary,
    actualValue: canary,
  }),
  new Errors.ServiceExecError({ ...base, service: canary }),
  new Errors.ServiceNotFoundError({ ...base, service: canary }),
  new Errors.ServiceStartError({
    ...base,
    service: canary,
    logTail: { ...{ extra: canary }, service: canary, lines: [canary], truncated: false },
    listener: {
      ...{ extra: canary },
      service: canary,
      port: 80,
      transport: "tcp",
      basis: "probe-target",
      state: "listening",
      listening: [{ ...{ extra: canary }, address: canary, port: 80 }],
    },
  }),
  new Errors.VolumeOperationError({ ...base, store: canary }),
  new Errors.ServiceCopyError({ ...base, service: canary }),
  new Errors.ArtifactTransferError({ ...base, artifactRef: canary }),
  new Errors.SecretNotFoundError({ ...text, secret: canary }),
  new Errors.SecretReferenceInvalidError({ ...text, reference: canary }),
  new Errors.SecretStoreUnavailableError({ ...text, storeId: canary, reason: "locked" }),
  new Errors.SecretsUnavailableError({
    ...text,
    failures: [
      { ...text, _tag: "SecretNotFoundError", secret: canary, services: [canary] },
      {
        ...text,
        _tag: "SecretStoreUnavailableError",
        storeId: canary,
        reason: "locked",
        services: [canary, canary],
      },
      { ...text, _tag: "SecretReferenceInvalidError", reference: canary, services: [canary] },
    ],
  }),
  new Errors.EnvironmentValueResolutionError({
    ...text,
    variable: canary,
    reference: canary,
    reason: "invalid-value",
  }),
  new Errors.PlanReplanRequiredError({ ...base, app: canary, valueModel: 1 }),
  new Errors.HealthcheckTargetUnsupportedError({
    ...text,
    service: canary,
    target: "service",
    probeRole: "readiness",
  }),
  new Errors.ProviderSetupUnsupportedHostError({
    ...setup,
    prerequisite: canary,
    host: { id: canary, versionId: canary },
  }),
] satisfies readonly ProviderError[];

test.each(errors)("reconstructs $_tag without credential fields or nested cause", (error) => {
  const redactor = createStandaloneRedactor("secrets", { authoritativeTokens: [canary] });
  const safe = redactProviderError(error, redactor, { cause: "omit" });
  expect(isProviderError(safe)).toBe(true);
  expect(safe._tag).toBe(error._tag);
  expect(safe).not.toHaveProperty("cause");
  expect(JSON.stringify(safe)).not.toContain(canary);
  expect(JSON.stringify(safe)).not.toContain('"cause"');
  expect(JSON.stringify(taggedErrorJson(safe))).not.toContain(canary);
  expect(taggedErrorJson(safe)).not.toHaveProperty("cause");
  const kept = redactProviderError(error, redactor);
  if ("cause" in error) expect(kept).toHaveProperty("cause", error.cause);
});

test("rejects unknown tags and incomplete provider-shaped objects", () => {
  expect(isProviderError({ ...base, _tag: "UntrustedError" })).toBe(false);
  expect(isProviderError({ _tag: "ProviderUnavailableError", message: canary })).toBe(false);
});

test("preserves the writer when rebuilding a protected-state error with a redacted path", () => {
  const redactor = createStandaloneRedactor("secrets", { authoritativeTokens: [canary] });
  const error = Errors.appliedStateVersionError({
    providerId: "lando",
    operation: "applied-state.read",
    path: `/state/${canary}.json`,
    storedVersion: 12,
    supportedVersion: 11,
    writtenBy: "4.15.0",
    reader: "4.14.0",
    scope: "provider",
  });

  expect(taggedErrorJson(redactProviderError(error, redactor))).toMatchObject({
    _tag: "AppliedStateVersionError",
    path: "/state/[redacted].json",
    writtenBy: "4.15.0",
  });
});

test("preserves and redacts ArtifactBuildError build context", () => {
  const redactor = createStandaloneRedactor("secrets", { authoritativeTokens: [canary] });
  const error = new Errors.ArtifactBuildError({
    ...base,
    service: canary,
    transcriptPath: AbsolutePath.make(`/tmp/${canary}/build.log`),
    outputTail: `tail ${canary}`,
  });

  const safe = redactProviderError(error, redactor);

  expect(safe._tag).toBe("ArtifactBuildError");
  expect(safe.service).toBe("[redacted]");
  expect(safe.transcriptPath).toBe(AbsolutePath.make("/tmp/[redacted]/build.log"));
  expect(safe.outputTail).toBe("tail [redacted]");
});
