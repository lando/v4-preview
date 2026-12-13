import { describe, expect, test } from "bun:test";
import { MANAGED_SOCKET_PATH_MAX_BYTES } from "@lando/container-runtime/podman/managed-invocation";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { HostPlatform } from "@lando/sdk/schema";
import { PluginDoctorReport } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

import {
  MANAGED_SOCKET_DATA_ROOT_SUFFIX,
  findInvalidManagedSocketPathCharacters,
  makeManagedRuntimeSocketPathCheck,
  managedSocketMaxDataRootBytes,
  managedSocketPathForDataRoot,
  managedSocketPathInvalidCharsError,
  managedSocketPathInvalidCharsRemediation,
  managedSocketPathOverLimitError,
  managedSocketPathOverLimitRemediation,
  validateManagedSocketPath,
  validateManagedSocketPathLength,
} from "../src/managed-runtime-socket-path.ts";

const runCheck = (platform: HostPlatform, userDataRoot: string | undefined, providerId = "lando") =>
  Effect.runPromise(
    makeManagedRuntimeSocketPathCheck().run({
      providerId,
      platform,
      env: {},
      userDataRoot,
      binDir: undefined,
      stateDir: undefined,
    }),
  );

const ALLOWED_SPECIAL_SEGMENTS = [
  "a=b",
  "a%b",
  "a%20b",
  "a#b",
  "a$b",
  "a b",
  "a,b",
  "a'b",
  'a"b',
  "a@b",
  "a+b",
  "a~b",
  "café",
] as const;

describe("managed socket path limits", () => {
  test("max data root is 107 minus the fixed runtime socket suffix", () => {
    const max = managedSocketMaxDataRootBytes;

    expect(MANAGED_SOCKET_DATA_ROOT_SUFFIX).toBe("/runtime/run/podman.sock");
    expect(max).toBe(
      MANAGED_SOCKET_PATH_MAX_BYTES - Buffer.byteLength(MANAGED_SOCKET_DATA_ROOT_SUFFIX, "utf8"),
    );
    expect(max).toBe(83);
    expect(managedSocketPathOverLimitRemediation(max)).toBe(
      "Set LANDO_USER_DATA_ROOT to a path of at most 83 bytes, then rerun the command.",
    );
  });

  test("accepts a socket path at the 107-byte boundary", () => {
    const socketPath = `/${"a".repeat(106)}`;

    const error = validateManagedSocketPathLength(socketPath);

    expect(Buffer.byteLength(socketPath, "utf8")).toBe(107);
    expect(error).toBeUndefined();
  });

  test("rejects a socket path over 107 UTF-8 bytes with shared details", () => {
    const socketPath = `/${"a".repeat(107)}`;

    const error = validateManagedSocketPathLength(socketPath, { operation: "plan-setup" });

    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error?.operation).toBe("plan-setup");
    expect(error?.remediation).toBe(
      "Set LANDO_USER_DATA_ROOT to a path of at most 83 bytes, then rerun the command.",
    );
    expect(error?.details).toEqual({
      socketPath,
      bytes: 108,
      limit: 107,
      maxDataRootBytes: 83,
    });
  });

  test("rejects multibyte paths by UTF-8 byte length, not string length", () => {
    const socketPath = `/${"é".repeat(54)}`;

    const error = managedSocketPathOverLimitError({ socketPath });

    expect(error.details).toMatchObject({ bytes: 109, limit: 107, maxDataRootBytes: 83 });
  });

  test.each(ALLOWED_SPECIAL_SEGMENTS)(
    "validateManagedSocketPath accepts allowed segment %s within byte limit",
    (segment) => {
      const root = `/tmp/lando-${segment}`;
      const socketPath = managedSocketPathForDataRoot(root);

      expect(Buffer.byteLength(root, "utf8")).toBeLessThanOrEqual(managedSocketMaxDataRootBytes);
      expect(findInvalidManagedSocketPathCharacters(socketPath)).toEqual([]);
      expect(validateManagedSocketPath(socketPath)).toBeUndefined();
    },
  );

  test.each([
    { label: "question-mark", segment: "a?b", expected: ["?"] },
    { label: "colon", segment: "a:b", expected: [":"] },
    { label: "nul", segment: "a\0b", expected: ["NUL"] },
    { label: "lf", segment: "a\nb", expected: ["LF"] },
    { label: "cr", segment: "a\rb", expected: ["CR"] },
    { label: "combined-deduplicated", segment: "a?b:c?d\n\r\0:", expected: ["?", ":", "LF", "CR", "NUL"] },
  ])("validateManagedSocketPath rejects forbidden $label character", ({ segment, expected }) => {
    const socketPath = managedSocketPathForDataRoot(`/tmp/lando-${segment}`);

    const error = validateManagedSocketPath(socketPath, { operation: "plan-setup" });

    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error?.providerId).toBe("lando");
    expect(error?.operation).toBe("plan-setup");
    expect(error?.message).toContain(expected.join(", "));
    expect(error?.remediation).toBe(
      "Set LANDO_USER_DATA_ROOT to a path without ?, :, NUL, or line breaks (at most 83 bytes), then rerun the command.",
    );
    expect(error?.remediation).toBe(managedSocketPathInvalidCharsRemediation());
    expect(error?.details).toEqual({
      socketPath,
      invalidCharacters: expected,
    });
  });

  test("managedSocketPathInvalidCharsError reports structured details and defaults", () => {
    const socketPath = "/tmp/bad?root/runtime/run/podman.sock";

    const error = managedSocketPathInvalidCharsError({ socketPath, invalidCharacters: ["?"] });

    expect(error.providerId).toBe("lando");
    expect(error.operation).toBe("setup");
    expect(error.details).toEqual({ socketPath, invalidCharacters: ["?"] });
  });

  test("validateManagedSocketPath reports forbidden characters before byte length", () => {
    const socketPath = `/${"a".repeat(106)}?x`;

    const error = validateManagedSocketPath(socketPath);

    expect(error?.details).toEqual({
      socketPath,
      invalidCharacters: ["?"],
    });
  });

  test("validateManagedSocketPath still rejects over-limit paths with allowed characters", () => {
    const socketPath = `/${"a".repeat(107)}`;

    const error = validateManagedSocketPath(socketPath);

    expect(error?.details).toEqual({
      socketPath,
      bytes: 108,
      limit: 107,
      maxDataRootBytes: 83,
    });
  });
});

describe("makeManagedRuntimeSocketPathCheck", () => {
  test.each(["docker", "podman"])("returns no reports for provider %s", async (providerId) => {
    expect(await runCheck("linux", `/${"a".repeat(100)}`, providerId)).toEqual([]);
  });
  for (const platform of ["darwin", "win32"] as const) {
    test(`returns no reports on ${platform}`, async () => {
      const root = `/${"a".repeat(100)}`;

      const reports = await runCheck(platform, root);

      expect(reports).toEqual([]);
    });
  }

  test("returns no reports when userDataRoot is missing", async () => {
    const reports = await runCheck("linux", undefined);

    expect(reports).toEqual([]);
  });

  test("returns no reports when the managed socket path is within the limit", async () => {
    const root = "/tmp/lando-short-root";

    const reports = await runCheck("linux", root);

    expect(Buffer.byteLength(managedSocketPathForDataRoot(root), "utf8")).toBeLessThanOrEqual(107);
    expect(reports).toEqual([]);
  });

  test("returns no reports on WSL when the path is within the limit", async () => {
    const root = "/home/user/.local/share/lando";

    const reports = await runCheck("wsl", root);

    expect(reports).toEqual([]);
  });

  test("returns one fail report with the shared remediation when over limit", async () => {
    const root = `/${"b".repeat(managedSocketMaxDataRootBytes + 1)}`;
    const socketPath = managedSocketPathForDataRoot(root);

    const reports = await runCheck("linux", root);

    expect(Buffer.byteLength(socketPath, "utf8")).toBeGreaterThan(107);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      name: "managed-runtime-socket-path",
      status: "fail",
      severity: "error",
    });
    expect(reports[0]?.solutions[0]).toMatchObject({
      kind: "manual",
      description: "Set LANDO_USER_DATA_ROOT to a path of at most 83 bytes, then rerun the command.",
    });
    expect(reports[0]?.context).toMatchObject({
      socketPath,
      limit: "107",
      maxDataRootBytes: "83",
    });
    const decoded = Schema.decodeUnknownResult(PluginDoctorReport, { onExcessProperty: "error" })(reports[0]);
    expect(Result.isSuccess(decoded)).toBe(true);
  });

  test.each(ALLOWED_SPECIAL_SEGMENTS)(
    "returns no reports for allowed special character segment %s",
    async (segment) => {
      const root = `/tmp/lando-${segment}`;

      expect(await runCheck("linux", root)).toEqual([]);
      expect(await runCheck("wsl", root)).toEqual([]);
    },
  );

  test.each([
    { label: "question-mark", root: "/tmp/lando?root", expected: "?" },
    { label: "colon", root: "/tmp/lando:root", expected: ":" },
    { label: "nul", root: "/tmp/lando\0root", expected: "NUL" },
    { label: "lf", root: "/tmp/lando\nroot", expected: "LF" },
    { label: "cr", root: "/tmp/lando\rroot", expected: "CR" },
  ])("returns a valid fail report for forbidden $label character", async ({ root, expected }) => {
    const socketPath = managedSocketPathForDataRoot(root);

    const reports = await runCheck("linux", root);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      name: "managed-runtime-socket-path",
      status: "fail",
      severity: "error",
    });
    expect(reports[0]?.runtimeStatus).toContain(expected);
    expect(reports[0]?.context).toEqual({
      socketPath,
      invalidCharacters: expected,
    });
    expect(reports[0]?.solutions[0]).toMatchObject({
      kind: "manual",
      description: managedSocketPathInvalidCharsRemediation(),
    });
    const decoded = Schema.decodeUnknownResult(PluginDoctorReport, { onExcessProperty: "error" })(reports[0]);
    expect(Result.isSuccess(decoded)).toBe(true);
  });
});
