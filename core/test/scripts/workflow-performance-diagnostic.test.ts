import { describe, expect, test } from "bun:test";

import {
  commandFailureFromStdout,
  setupFileSyncStatusFromStdout,
} from "../../../scripts/workflow-performance-diagnostic.ts";

const setupStdout = (input: { readonly ok: boolean; readonly fileSyncStatus?: string }): string =>
  JSON.stringify({
    apiVersion: "v4",
    command: "meta:setup",
    ok: input.ok,
    ...(input.ok
      ? {
          result: {
            dryRun: false,
            providerId: "lando",
            installDir: "/opt/lando",
            fileSyncStatus: input.fileSyncStatus,
            caInheritConfigured: false,
            hostChanges: [],
          },
        }
      : { error: { _tag: "SetupStepFailedError", message: "setup failed" } }),
    warnings: [],
    deprecations: [],
  });

describe("workflow performance setup diagnostics", () => {
  test.each(["deferred", "installed", "satisfied", "unavailable"] as const)(
    "decodes the %s file-sync status from the setup result envelope",
    (fileSyncStatus) => {
      expect(setupFileSyncStatusFromStdout(setupStdout({ ok: true, fileSyncStatus }))).toBe(fileSyncStatus);
    },
  );

  test.each([setupStdout({ ok: false }), setupStdout({ ok: true }), "not-json"])(
    "rejects setup output without a successful typed result",
    (stdout) => {
      expect(setupFileSyncStatusFromStdout(stdout)).toBeUndefined();
    },
  );
});

describe("workflow performance command failures", () => {
  const failed = (error: object) =>
    JSON.stringify({
      apiVersion: "v4",
      command: "app:start",
      ok: false,
      warnings: [],
      deprecations: [],
      error: { message: "private message", remediation: "private remediation", ...error },
    });

  test("retains only known identities and enum values", () => {
    const unknown = "private-token";
    expect(commandFailureFromStdout(failed({ _tag: unknown }))).toBeUndefined();
    expect(
      commandFailureFromStdout(
        failed({
          _tag: "ProviderUnavailableError",
          cause: { _tag: unknown },
          status: 600,
          reason: unknown,
          smokeOperation: unknown,
        }),
      ),
    ).toEqual({ _tag: "ProviderUnavailableError" });
    expect(
      commandFailureFromStdout(
        failed({
          _tag: "ProviderUnavailableError",
          smokeOperation: "base-image",
          status: 504.5,
        }),
      ),
    ).toEqual({ _tag: "ProviderUnavailableError", smokeOperation: "base-image" });
  });

  test("reads the first build step failure without exposing its transcript", () => {
    expect(
      commandFailureFromStdout(
        failed({
          _tag: "BuildPhaseFailedError",
          failures: [{ _tag: "BuildStepFailedError", transcriptPath: "/private/path", outputTail: "secret" }],
        }),
      ),
    ).toEqual({ _tag: "BuildPhaseFailedError", cause: "BuildStepFailedError" });
  });

  test("ignores earlier failures if the terminal line is missing, malformed or successful", () => {
    const failure = failed({ _tag: "CaError" });
    for (const last of ["broken", "{}", setupStdout({ ok: true, fileSyncStatus: "satisfied" })]) {
      expect(commandFailureFromStdout(`${failure}\n${last}\n`)).toBeUndefined();
    }
    expect(commandFailureFromStdout(`noise\n${failure}\n[truncated]`)).toEqual({ _tag: "CaError" });
  });
});
