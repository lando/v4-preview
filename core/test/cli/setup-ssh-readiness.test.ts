import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestDownloader, makeTestInteractionService } from "@lando/core/testing";
import { GlobalConfigSources } from "@lando/engine/services/config";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { layerWith as httpClientLayerWith } from "@lando/http-client/live";
import { makeLandoPaths } from "@lando/paths";
import { MessageWarnEvent } from "@lando/sdk/events";
import { AbsolutePath, AppId, GlobalConfig, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  ConfigService,
  Downloader,
  EventService,
  GlobalAppService,
  InteractionService,
  PathsService,
  RuntimeProviderRegistry,
  SshService,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry, makeTestSshService } from "@lando/sdk/test";
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { setupSpec } from "../../src/cli/command-specs/meta-setup.ts";
import { runShellServiceSetupStep } from "../../src/cli/commands/setup/setup-service-steps.ts";
import { makeSetupReadinessRecorder } from "../../src/cli/commands/setup/setup-steps.ts";
import { type SetupReadinessStep, readSetupReadiness } from "../../src/cli/commands/setup-readiness.ts";
import { globalAppForProvider } from "../_support/global-provider.ts";
import { globalPlanAt } from "../_support/global-teardown-harness.ts";

test.each([
  { state: "running", exitCode: 0, status: "satisfied", probes: 1 },
  { state: "running", exitCode: 2, status: "unavailable", probes: 60 },
  { state: "exited", exitCode: 0, status: "unavailable", probes: 0 },
] as const)(
  "setup records $status when sidecar is $state with agent probe exit $exitCode",
  async (scenario) => {
    // Given: the real setup command with an isolated record and a provider boundary double.
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-ssh-readiness-"));
    const root = AbsolutePath.make(join(userDataRoot, "global"));
    const plan = globalPlanAt(root, {
      kind: "command",
      command: ["check-agent"],
      timeoutSeconds: 5,
      intervalSeconds: 1,
      retries: 1,
    });
    const warnings: MessageWarnEvent[] = [];
    const selections: string[] = [];
    const inspecting = Effect.runSync(Deferred.make<void>());
    let probes = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
      inspect: () =>
        Effect.succeed({
          app: AppId.make("global"),
          service: ServiceName.make("ssh-agent"),
          providerId: ProviderId.make("lando"),
          status: scenario.state,
          publications: { status: "present" as const, bindings: [] },
        }).pipe(Effect.tap(() => Deferred.succeed(inspecting, undefined))),
      exec: () =>
        Effect.sync(() => {
          probes++;
          return { exitCode: scenario.exitCode, stdout: "", stderr: "" };
        }),
    };
    const config = Schema.decodeUnknownSync(GlobalConfig)({ userDataRoot, defaultProvider: "lando" });
    const downloader = Effect.runSync(makeTestDownloader());
    const interaction = makeTestInteractionService();
    const ssh = makeTestSshService();
    const events = EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          if (Schema.is(MessageWarnEvent)(event)) warnings.push(event);
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("unused subscription"),
      waitFor: () => Effect.die("unused event wait"),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.die("unused event wait"),
      query: () => Effect.succeed([]),
    });
    try {
      // When: setup runs and the existing readiness budget elapses on a virtual clock.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            setupSpec.run({
              installDir: "/opt/lando",
              flags: {
                "skip-provider": true,
                "skip-install-ca": true,
                "skip-proxy": true,
                "no-interactive": true,
              },
            }),
          );
          yield* Deferred.await(inspecting);
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(GlobalConfigSources, { env: {}, sources: { user: false, env: false } }),
              Layer.succeed(ConfigService, {
                load: Effect.succeed(config),
                get: (key) => Effect.succeed(config[key]),
              }),
              Layer.succeed(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  resolveAppliedPlan: () => Effect.succeed(plan),
                  list: Effect.succeed([ProviderId.make("lando")]),
                  select: (plan) =>
                    Effect.sync(() => {
                      selections.push(typeof plan === "string" ? plan : (plan?.provider ?? "default"));
                      return provider;
                    }),
                }),
              ),
              Layer.succeed(SshService, { ...ssh, id: "sidecar" }),
              Layer.succeed(GlobalAppService, {
                ...globalAppForProvider(ProviderId.make("lando")),
                root: Effect.succeed(root),
                paths: Effect.succeed({
                  root,
                  distLandofile: AbsolutePath.make(join(userDataRoot, "global", ".lando.dist.yml")),
                  userLandofile: AbsolutePath.make(join(userDataRoot, "global", ".lando.yml")),
                }),
              }),
              Layer.succeed(PathsService, makeLandoPaths()),
              BunFileSystem.layer,
              Layer.succeed(EventService, events),
              Layer.succeed(Downloader, downloader.service),
              Layer.succeed(InteractionService, interaction.service),
              httpClientLayerWith({
                fetch: (() =>
                  Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch,
              }),
              TestClock.layer(),
            ),
          ),
        ),
      );
      const readiness = await Effect.runPromise(readSetupReadiness(userDataRoot));
      const shell = readiness?.steps.find((step) => step.id === "shell");
      // Then: an unavailable agent warns, but later setup steps still run and setup succeeds.
      expect(result).toMatchObject({ providerId: "lando", fileSyncStatus: "satisfied" });
      expect(shell?.status).toBe(scenario.status);
      expect(probes).toBe(scenario.probes);
      expect(selections).not.toContain("default");
      expect(ssh.calls).toEqual([{ op: "setup", opts: { force: false } }]);
      if (scenario.status === "unavailable") {
        expect(readiness?.status).toBe("failed");
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_SSH_AGENT_UNAVAILABLE",
          remediation: shell?.remediation ?? "missing remediation",
          context: {
            phase: "setup",
            error: "SshAgentUnavailableError",
            reason: "sidecar-not-running",
          },
        });
        expect(warnings[0]?.body).toContain(shell?.evidence ?? "missing evidence");
        expect(shell?.evidence).toContain(scenario.state === "exited" ? "stopped" : "30 seconds");
        expect(shell?.evidence).toContain("Last probe failure:");
        expect(shell?.evidence).toContain(
          scenario.state === "exited"
            ? "container status: exited"
            : "SSH readiness command exited with code 2",
        );
        expect(shell?.remediation).toContain("lando setup");
      } else {
        expect(warnings).toEqual([]);
      }
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  },
);

test.each([
  { id: "host", skip: false, status: "satisfied" },
  { id: "test", skip: false, status: "satisfied" },
  { id: "sidecar", skip: true, status: "skipped" },
] as const)("shell step preserves $id behavior when skip=$skip", async ({ id, skip, status }) => {
  // Given
  const steps: SetupReadinessStep[] = [];
  const ssh = makeTestSshService();
  const recorder = {
    ...makeSetupReadinessRecorder(undefined, "lando"),
    record: (step: SetupReadinessStep) =>
      Effect.sync(() => {
        steps.push(step);
      }),
  };
  // When
  await Effect.runPromise(
    runShellServiceSetupStep({ flags: { "skip-shell-integration": skip } }, recorder).pipe(
      Effect.provideService(SshService, { ...ssh, id }),
      Effect.provideService(PathsService, makeLandoPaths()),
    ),
  );
  // Then: no runtime registry is needed for other implementations or a skipped sidecar.
  expect(steps.map((step) => step.status)).toEqual([status]);
  expect(ssh.calls).toHaveLength(skip ? 0 : 1);
});
