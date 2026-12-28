import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type AppPlan, PortablePath, ServiceName } from "@lando/sdk/schema";
import { type ApplyOptions, RuntimeProviderRegistry, SshService } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit, Scope } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/ssh/intent.ts";
import * as agentProbe from "../../src/subsystems/ssh-agent/agent-probe.ts";
import * as worker from "../../src/subsystems/ssh-agent/detached-worker.ts";
import * as agentDiscovery from "../../src/subsystems/ssh-agent/host-agent-discovery.ts";
import type { AgentRelaySession } from "../../src/subsystems/ssh-agent/session.ts";
import { approvedAgentFixture } from "../_support/project-agent-approval.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

test.each(["sidecar", "host"] as const)(
  "selected-service rebuild preserves the SSH overlay in %s mode",
  async (mode) => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "rebuild-agent-"));
    const socketPath = join(root, "upstream.sock");
    const probe = spyOn(agentProbe, "probeSshAgent").mockResolvedValue({ identities: 0 });
    const discover = spyOn(agentDiscovery, "discoverHostSshAgent").mockReturnValue(
      Effect.succeed({ upstream: { _tag: "unix", path: socketPath, source: "explicit" }, identities: 0 }),
    );
    const selected: AppPlan = makeAppPlanFixture({
      ...plan,
      root: AbsolutePath.make(root),
      extensions: { [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode } },
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          extensions: { [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode } },
        }),
        [ServiceName.make("other")]: makeServicePlanFixture({ ...web, name: ServiceName.make("other") }),
      },
      primaryService: plan.primaryService,
    });
    const applied: AppPlan[] = [];
    const applyOptions: (ApplyOptions | undefined)[] = [];
    const harness = makeHarness({
      plannedApp: selected,
      onApply: (value, options) => {
        applied.push(value);
        applyOptions.push(options);
      },
    });
    const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
    let closed = 0;
    const released = Promise.withResolvers<void>();
    const startWorker = spyOn(worker, "startDetachedAgentRelayWorker").mockImplementation((options) => {
      const session: AgentRelaySession = {
        appId: selected.id,
        sessionId: "rebuild-session",
        kind: "ssh",
        socketName: "agent.sock",
        mount: { _tag: "bind-directory", directory: AbsolutePath.make(join(root, "relay")) },
        closed: released.promise,
        close: async () => {
          closed += 1;
          released.resolve();
        },
      };
      return (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session));
    });
    try {
      // When
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
              Scope.close(scope, Exit.void),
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
                    sshAgent: { mode: mode === "sidecar" ? "managed" : "host", socket: socketPath },
                  },
                  selected.root,
                ),
              },
              { scope },
            );
          }),
        ).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: harness.runtimeProviderRegistry,
              select: () =>
                Effect.succeed({
                  ...provider,
                  capabilities: { ...provider.capabilities, agentSocket: { delivery: "bind-directory" } },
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
      expect(Object.keys(applied[0]?.services ?? {})).toEqual(["web"]);
      expect(applied[0]?.services[web.name]?.environment.SSH_AUTH_SOCK).toBe(
        "/run/lando/ssh-agent/agent.sock",
      );
      expect(applyOptions[0]).not.toHaveProperty(["serviceEnvironment", web.name, "SSH_AUTH_SOCK"]);
      expect(applyOptions[0]?.recordedPlan?.services[web.name]?.environment.SSH_AUTH_SOCK).toBe(
        "/run/lando/ssh-agent/agent.sock",
      );
      expect(applied[0]?.services[web.name]?.mounts).toContainEqual({
        type: "bind",
        source: AbsolutePath.make(join(root, "relay")),
        target: PortablePath.make("/run/lando/ssh-agent"),
        readOnly: true,
        createHostPath: false,
        realization: "passthrough",
        origin: "integration",
      });
      expect(closed).toBe(1);
    } finally {
      startWorker.mockRestore();
      probe.mockRestore();
      discover.mockRestore();
      await rm(root, { recursive: true, force: true });
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test.each(["sidecar", "host"] as const)(
  "selected-service rebuild honors %s failure policy without agent delivery",
  async (mode) => {
    // Given
    const selected: AppPlan = makeAppPlanFixture({
      ...plan,
      extensions: { [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode } },
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          extensions: { [SSH_AGENT_PLAN_EXTENSION_KEY]: { mode } },
        }),
      },
      primaryService: plan.primaryService,
    });
    const applied: AppPlan[] = [];
    const harness = makeHarness({
      plannedApp: selected,
      onApply: (value) => {
        applied.push(value);
      },
    });
    try {
      // When
      const result = await Effect.runPromise(
        rebuildApp(
          { services: [web.name] },
          {
            plan: selected,
            root: selected.root,
            app: { kind: "user", id: selected.id, root: selected.root },
            landofile: literalTestLandofile(
              {
                name: selected.name,
                services: {},
                sshAgent: { mode: mode === "sidecar" ? "managed" : "host" },
              },
              selected.root,
            ),
          },
        ).pipe(
          Effect.result,
          Effect.provide(approvedAgentFixture(selected.root)),
          Effect.provide(harness.layer),
        ),
      );
      // Then
      if (mode === "host") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "SshAgentUnavailableError", reason: "capability-missing" },
        });
        expect(applied).toEqual([]);
      } else {
        expect(result._tag).toBe("Success");
        expect(applied).toHaveLength(1);
        expect(applied[0]?.services[web.name]?.environment.SSH_AUTH_SOCK).toBeUndefined();
        expect(applied[0]?.services[web.name]?.mounts).toEqual([]);
        expect(harness.events.filter((event) => event._tag === "message.warn")).toMatchObject([
          { code: "LANDO_SSH_AGENT_UNAVAILABLE", context: { phase: "start" } },
        ]);
      }
    } finally {
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

import { literalTestLandofile } from "../compiled-landofile.ts";
