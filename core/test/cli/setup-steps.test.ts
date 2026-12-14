import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSyncEngine } from "@lando/core/services";
import { makeRedactionService } from "@lando/redaction/service";
import { mergeFailure } from "@lando/sdk/command-result";
import { PrivilegeCredentialsRequiredError } from "@lando/sdk/errors";
import { TestFileSyncEngine } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer } from "effect";

import {
  type SetupReadinessRecorder,
  makeSetupReadinessRecorder,
  runFileSyncSetupStep,
} from "../../src/cli/commands/setup/setup-steps.ts";
import type { ResolvedSetupNetworkTrust } from "../../src/cli/commands/setup-network-trust.ts";
import { type SetupReadinessStep, setupReadinessPath } from "../../src/cli/commands/setup-readiness.ts";

const network = {
  proxy: { noProxy: [], injectIntoServices: false },
  ca: { trustHost: true, certs: [], loadedCerts: [], injectIntoServices: true },
} satisfies ResolvedSetupNetworkTrust;

const slowProvider = {
  capabilities: { bindMountPerformance: "slow", fileSyncTargets: "prepared-volume" },
} as const;
const nativeProvider = { capabilities: { bindMountPerformance: "native" } } as const;

const makeRecorder = () => {
  const steps: SetupReadinessStep[] = [];
  const record = (step: SetupReadinessStep) =>
    Effect.sync(() => {
      steps.push(step);
    });
  const recorder: SetupReadinessRecorder = {
    record,
    recordFailure: (id, cause) =>
      record({ id, status: "failed", evidence: String(cause), remediation: "retry" }),
    recordUnavailable: (id, serviceName) =>
      record({
        id,
        status: "unavailable",
        evidence: `${serviceName} setup service is not available.`,
        remediation: "install an engine",
      }),
    setRuntimeService: () => undefined,
  };
  return { recorder, steps };
};

describe("file-sync setup step", () => {
  test("returns installed and calls setup when an engine service is present", async () => {
    const calls: string[] = [];
    const { recorder, steps } = makeRecorder();
    const fileSync = FileSyncEngine.of({
      ...TestFileSyncEngine,
      setup: () =>
        Effect.sync(() => {
          calls.push("setup");
        }),
    });

    const status = await Effect.runPromise(
      runFileSyncSetupStep({
        provider: slowProvider,
        input: {},
        userDataRoot: "/tmp/lando-test",
        network,
        recorder,
      }).pipe(
        Effect.provide(
          Layer.merge(
            FileSyncResolver.layerWithEngine(fileSync, { platform: ["linux", "darwin", "win32"] }),
            Layer.succeed(PathsService, makeLandoPaths()),
          ),
        ),
      ),
    );

    expect(status).toBe("installed");
    expect(calls).toEqual(["setup"]);
    expect(steps.map((step) => step.status)).toEqual(["installed"]);
  });

  test("returns unavailable when no engine service can be resolved", async () => {
    const { recorder, steps } = makeRecorder();

    const status = await Effect.runPromise(
      runFileSyncSetupStep({
        provider: slowProvider,
        input: {},
        userDataRoot: "/tmp/lando-test",
        network,
        recorder,
      }),
    );

    expect(status).toBe("unavailable");
    expect(steps.map((step) => step.status)).toEqual(["skipped"]);
  });

  test.each([undefined, "mutagen"])(
    "records deferred setup without inventing an engine id (%s)",
    async (defaultEngine) => {
      const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-step-deferred-"));
      const { recorder, steps } = makeRecorder();
      try {
        const status = await Effect.runPromise(
          runFileSyncSetupStep({
            provider: slowProvider,
            input: { flags: { "skip-file-sync": true } },
            ...(defaultEngine === undefined ? {} : { defaultEngine }),
            userDataRoot,
            network,
            recorder,
          }),
        );

        expect(status).toBe("deferred");
        expect(steps.map((step) => step.status)).toEqual(["deferred"]);
      } finally {
        await rm(userDataRoot, { recursive: true, force: true });
      }
    },
  );

  test("returns satisfied without resolving an engine for native bind mounts", async () => {
    const { recorder, steps } = makeRecorder();

    const status = await Effect.runPromise(
      runFileSyncSetupStep({
        provider: nativeProvider,
        input: {},
        userDataRoot: undefined,
        network,
        recorder,
      }),
    );

    expect(status).toBe("satisfied");
    expect(steps.map((step) => step.status)).toEqual(["satisfied"]);
  });
});

describe("setup readiness recorder", () => {
  test.each([
    ["interrupt", Cause.interrupt(1), "in-progress"],
    [
      "cleanup and interrupt",
      mergeFailure(Cause.interrupt(1), Cause.fail("cleanup"), "cleanup"),
      "in-progress",
    ],
    ["failure and interrupt", mergeFailure(Cause.fail("provider"), Cause.interrupt(1), "peer"), "failed"],
    ["defect and interrupt", mergeFailure(Cause.die("provider"), Cause.interrupt(1), "peer"), "failed"],
  ] as const)("finish records the correct status for %s", async (_name, cause, status) => {
    const root = await mkdtemp(join(tmpdir(), "lando-setup-finish-"));
    try {
      const recorder = makeSetupReadinessRecorder(root, "test");
      await Effect.runPromise(recorder.start);
      await Effect.runPromise(recorder.finish(Exit.failCause(cause)));
      expect(JSON.parse(await readFile(setupReadinessPath(root), "utf8"))).toMatchObject({ status });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("finish records a failed step when the run is cancelled afterward", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-setup-finish-"));
    try {
      const recorder = makeSetupReadinessRecorder(root, "test");
      await Effect.runPromise(recorder.start);
      await Effect.runPromise(recorder.recordFailure("runtime", new Error("runtime failed")));
      await Effect.runPromise(recorder.finish(Exit.failCause(Cause.interrupt(1))));
      expect(JSON.parse(await readFile(setupReadinessPath(root), "utf8"))).toMatchObject({
        status: "failed",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("masks registered exact values in persisted failure evidence and remediation", async () => {
    // Given
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-registered-redaction-"));
    try {
      const redaction = makeRedactionService();
      const recorder = makeSetupReadinessRecorder(userDataRoot, "podman", redaction);
      Effect.runSync(redaction.registerValues(["readiness-canary-1252"]));
      // When
      await Effect.runPromise(
        recorder.recordFailure("provider", new Error("connection rejected readiness-canary-1252")),
      );
      // Then: inspect the persisted bytes, not the redacting read helper.
      const persisted: unknown = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8"));
      expect(persisted).toMatchObject({
        status: "in-progress",
        providerId: "podman",
        steps: [
          {
            id: "provider",
            status: "failed",
            evidence: "provider setup failed: connection rejected [redacted]",
            remediation: expect.stringContaining("Last failure: connection rejected [redacted]"),
          },
        ],
      });
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("a failure that names its own fix records that fix instead of the platform hint", async () => {
    // Given
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-own-remediation-"));
    try {
      const recorder = makeSetupReadinessRecorder(userDataRoot, "lando");
      const cause = new PrivilegeCredentialsRequiredError({
        purpose: "install uidmap",
        message:
          "Lando needs administrator access to install uidmap, and this run cannot ask for a password.",
        remediation: "Run `sudo -v` in this terminal, then rerun `lando setup`.",
      });
      // When
      await Effect.runPromise(recorder.recordFailure("provider", cause));
      // Then
      const remediation = recorder.firstFailedStep()?.remediation ?? "";
      expect(remediation.startsWith("Run `sudo -v` in this terminal, then rerun `lando setup`.")).toBe(true);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("firstFailedStep returns the first failed record and ignores later failures", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-first-failed-"));
    try {
      const recorder = makeSetupReadinessRecorder(userDataRoot, "lando");
      expect(recorder.firstFailedStep()).toBeUndefined();
      await Effect.runPromise(recorder.record({ id: "provider", status: "satisfied", evidence: "ok" }));
      expect(recorder.firstFailedStep()).toBeUndefined();
      await Effect.runPromise(recorder.recordFailure("ca", new Error("ca boom")));
      await Effect.runPromise(recorder.recordFailure("proxy", new Error("proxy boom")));
      const first = recorder.firstFailedStep();
      expect(first?.id).toBe("ca");
      expect(first?.status).toBe("failed");
      expect(first?.evidence).toContain("ca boom");
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });
});

import { FileSyncResolver } from "@lando/engine/plugins/file-sync-resolver";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
