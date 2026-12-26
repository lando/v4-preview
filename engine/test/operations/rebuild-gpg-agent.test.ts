import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type AppPlan, PortablePath } from "@lando/sdk/schema";
import { type ApplyOptions, RuntimeProviderRegistry, SshService } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit, Scope } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import * as gpgAgentModule from "../../src/operations/start-gpg-agent.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/gpg-agent/intent.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/ssh/intent.ts";
import * as agentProbe from "../../src/subsystems/ssh-agent/agent-probe.ts";
import * as worker from "../../src/subsystems/ssh-agent/detached-worker.ts";
import type { AgentRelaySession } from "../../src/subsystems/ssh-agent/session.ts";
import { approvedAgentFixture } from "../_support/project-agent-approval.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

for (const prepareExit of [0, 1]) {
  test(`selected-service rebuild composes the gpg overlay and prepares GNUPGHOME right after apply (exit ${prepareExit})`, async () => {
    // Given
    const selected: AppPlan = makeAppPlanFixture({
      ...plan,
      extensions: {
        [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode: "sidecar" },
        [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: true },
      },
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          extensions: {
            [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode: "sidecar" },
            [GPG_AGENT_PLAN_EXTENSION_KEY]: { forward: true },
          },
        }),
      },
      primaryService: plan.primaryService,
    });
    const root = await mkdtemp(join(tmpdir(), "rebuild-gpg-agent-"));
    const socketPath = join(root, "ssh-upstream.sock");
    const probe = spyOn(agentProbe, "probeSshAgent").mockResolvedValue({ identities: 0 });
    const applied: AppPlan[] = [];
    const applyOptions: (ApplyOptions | undefined)[] = [];
    const calls: string[] = [];
    const harness = makeHarness({
      plannedApp: selected,
      onApply: (value, options) => {
        applied.push(value);
        applyOptions.push(options);
        calls.push("apply");
      },
      onBuildApp: () => calls.push("build-app"),
    });
    const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
    let closed = 0;
    const gpgSession = spyOn(gpgAgentModule, "startGpgAgentSession").mockImplementation(
      (_plan, _app, _capabilities, _intent, options = {}) =>
        Effect.succeed({
          session: {
            appId: selected.id,
            sessionId: "gpg-rebuild-session",
            kind: "gpg",
            socketName: "S.gpg-agent",
            mount: { _tag: "bind-directory", directory: AbsolutePath.make("/relay/gpg-socket") },
            closed: Promise.resolve(),
            close: async () => {
              closed += 1;
            },
          } satisfies AgentRelaySession,
          keyringDir: "/relay/gpg-keyring",
        }).pipe(
          Effect.tap((agent) =>
            options.managed === undefined
              ? Effect.void
              : Scope.addFinalizer(
                  options.managed.scope,
                  Effect.promise(() => agent.session.close()),
                ),
          ),
        ),
    );
    const startWorker = spyOn(worker, "startDetachedAgentRelayWorker").mockImplementation((options) => {
      const session: AgentRelaySession = {
        appId: selected.id,
        sessionId: "rebuild-ssh-session",
        kind: "ssh",
        socketName: "agent.sock",
        mount: { _tag: "bind-directory", directory: AbsolutePath.make(join(root, "relay")) },
        closed: Promise.resolve(),
        close: async () => undefined,
      };
      return (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session));
    });
    try {
      // When
      const result = await Effect.runPromise(
        Effect.result(
          Effect.scoped(
            Effect.gen(function* () {
              const scope = yield* Effect.acquireRelease(Scope.make(), (scopeHandle) =>
                Scope.close(scopeHandle, Exit.void),
              );
              return yield* rebuildApp(
                { services: [web.name] },
                {
                  plan: selected,
                  root: selected.root,
                  app: { kind: "user", id: selected.id, root: selected.root },
                  landofile: literalTestLandofile(
                    {
                      name: selected.name,
                      services: {},
                      sshAgent: { mode: "managed" },
                      gpgAgent: { forward: true },
                    },
                    selected.root,
                  ),
                },
                { scope },
              );
            }),
          ),
        ).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: harness.runtimeProviderRegistry,
              select: () =>
                Effect.succeed({
                  ...provider,
                  capabilities: { ...provider.capabilities, agentSocket: { delivery: "bind-directory" } },
                  bringDownObserved: (observed, containers) =>
                    Effect.sync(() => {
                      calls.push(`stop:${observed.service}`);
                      return {
                        service: observed.service,
                        action: containers === "stop" ? "stopped" : "removed",
                      };
                    }),
                  exec: () =>
                    Effect.sync(() => {
                      calls.push("gpg-prepare");
                      return { exitCode: prepareExit, stdout: "", stderr: "" };
                    }),
                }),
            }),
          ),
          Effect.provideService(SshService, {
            id: "sidecar",
            setup: () => Effect.void,
            getAgentSocket: (appId) => Effect.succeed({ appId, socketPath }),
          }),
          Effect.provide(approvedAgentFixture(selected.root)),
          Effect.provide(harness.layer),
        ),
      );
      // Then
      expect(applied).toHaveLength(1);
      expect(applied[0]?.services[web.name]?.environment.GNUPGHOME).toBe("/tmp/lando-gnupg");
      expect(applyOptions[0]).not.toHaveProperty(["serviceEnvironment", web.name, "GNUPGHOME"]);
      expect(applyOptions[0]?.recordedPlan?.services[web.name]?.environment.GNUPGHOME).toBe(
        "/tmp/lando-gnupg",
      );
      expect(applied[0]?.services[web.name]?.environment.SSH_AUTH_SOCK).toBe(
        "/run/lando/ssh-agent/agent.sock",
      );
      expect(applyOptions[0]).not.toHaveProperty(["serviceEnvironment", web.name, "SSH_AUTH_SOCK"]);
      expect(applied[0]?.services[web.name]?.mounts).toContainEqual({
        type: "bind",
        source: "/relay/gpg-socket",
        target: PortablePath.make("/run/lando/gpg-agent"),
        readOnly: true,
        createHostPath: false,
        realization: "passthrough",
        origin: "integration",
      });
      expect(closed).toBe(1);
      if (prepareExit === 0) {
        expect(result._tag).toBe("Success");
        expect(calls).toEqual(["stop:web", "apply", "gpg-prepare", "build-app"]);
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "GpgAgentTransportError", stage: "worker" },
        });
        expect(calls).toEqual(["stop:web", "apply", "gpg-prepare"]);
      }
    } finally {
      startWorker.mockRestore();
      gpgSession.mockRestore();
      probe.mockRestore();
      await rm(root, { recursive: true, force: true });
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

import { literalTestLandofile } from "../compiled-landofile.ts";
