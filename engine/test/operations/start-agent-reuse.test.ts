import { expect, spyOn, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, type AppPlan, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { ProcessRunner, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit, Schema, Scope, Stream } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import * as gpgDiscovery from "../../src/subsystems/gpg-agent/discovery.ts";
import { GPG_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/gpg-agent/intent.ts";
import { SSH_AGENT_PLAN_EXTENSION_KEY } from "../../src/subsystems/ssh/intent.ts";
import * as worker from "../../src/subsystems/ssh-agent/detached-worker.ts";
import * as sshDiscovery from "../../src/subsystems/ssh-agent/host-agent-discovery.ts";
import { AgentRelayWorkerInput } from "../../src/subsystems/ssh-agent/worker-protocol.ts";
import { approvedAgentFixture } from "../_support/project-agent-approval.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { relayHarness } from "../subsystems/ssh-agent/reuse-harness.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

test.each([
  ["start", startApp],
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const)(
  "%s carries the recorded Podman approval into an existing app's detached volume relay",
  async (_operation, activate) => {
    const relay = await relayHarness("ssh", "volume-relay");
    const socketPath = join(relay.root, "upstream.sock");
    const marker = podmanStorage("unix:///podman.sock").identity;
    const root = AbsolutePath.make(relay.root);
    const extension = SSH_AGENT_PLAN_EXTENSION_KEY;
    const intent = { mode: "host" };
    const selected = makeAppPlanFixture({
      ...plan,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: plan.name },
      extensions: { [extension]: intent },
      services: { [web.name]: makeServicePlanFixture({ ...web, extensions: { [extension]: intent } }) },
      primaryService: plan.primaryService,
    });
    const applied = appliedPlanRecord({ ...selected, engineIdentity: marker });
    const harness = makeHarness({
      plannedApp: selected,
      appliedPlans: [applied],
      resolveAppliedPlan: () => Effect.succeed(applied),
      providerOverrides: { readEngineIdentity: Effect.succeed(marker) },
    });
    const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
    const sshSource = spyOn(sshDiscovery, "discoverHostSshAgent").mockReturnValue(
      Effect.succeed({ upstream: { _tag: "unix", path: socketPath, source: "explicit" }, identities: 0 }),
    );
    const approvals: AgentRelayWorkerInput["approvedStorage"][] = [];
    const original = worker.startDetachedAgentRelayWorker;
    const startWorker = spyOn(worker, "startDetachedAgentRelayWorker").mockImplementation((options) =>
      original({
        ...options,
        spawnWorker: (spec) => {
          const child = relay.options.spawnWorker(spec);
          return {
            ...child,
            writeStdin: async (text) => {
              approvals.push(
                Schema.decodeUnknownSync(Schema.fromJsonString(AgentRelayWorkerInput))(text).approvedStorage,
              );
              await child.writeStdin(text);
            },
          };
        },
        isAlive: relay.options.isAlive,
        identify: relay.options.identify,
        terminateProcess: relay.options.terminateProcess,
      }),
    );
    try {
      await Effect.runPromise(
        activate(
          {},
          {
            plan: selected,
            root: selected.root,
            app: { kind: "user", id: selected.id, root: selected.root },
            landofile: literalTestLandofile(
              { name: selected.name, services: {}, sshAgent: { mode: "host", socket: socketPath } },
              selected.root,
            ),
          },
        ).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: harness.runtimeProviderRegistry,
              select: () =>
                Effect.succeed({
                  ...provider,
                  capabilities: { ...provider.capabilities, agentSocket: { delivery: "volume-relay" } },
                }),
            }),
          ),
          Effect.provide(approvedAgentFixture(selected.root)),
          Effect.provide(harness.layer),
        ),
      );
      expect(approvals).toEqual([marker]);
    } finally {
      startWorker.mockRestore();
      sshSource.mockRestore();
      await relay.cleanup();
      await rm(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

for (const failFirst of [false, true]) {
  test.each(["ssh", "gpg"] as const)(
    `two starts and selected-service rebuild retain the %s worker, preparation fails first=${failFirst}`,
    async (kind) => {
      // Given
      const relay = await relayHarness(kind, "bind-directory");
      const socketPath = join(relay.root, "upstream.sock");
      const sshSource = spyOn(sshDiscovery, "discoverHostSshAgent").mockReturnValue(
        Effect.succeed({ upstream: { _tag: "unix", path: socketPath, source: "explicit" }, identities: 0 }),
      );
      const gpgSource = spyOn(gpgDiscovery, "discoverHostGpgAgent").mockReturnValue(
        Effect.succeed({ _tag: "unix", path: socketPath, source: "explicit" }),
      );
      const extension = kind === "ssh" ? SSH_AGENT_PLAN_EXTENSION_KEY : GPG_AGENT_PLAN_EXTENSION_KEY;
      const intent = kind === "ssh" ? { mode: "host" } : { forward: true };
      const selected: AppPlan = makeAppPlanFixture({
        ...plan,
        root: AbsolutePath.make(relay.root),
        extensions: { [extension]: intent },
        services: { [web.name]: makeServicePlanFixture({ ...web, extensions: { [extension]: intent } }) },
        primaryService: plan.primaryService,
      });
      const calls: string[] = [];
      const applied: AppPlan[] = [];
      let generation = 0;
      let failExport = false;
      let failProgress = false;
      const scope = await Effect.runPromise(Scope.make());
      const exports: number[] = [];
      const harness = makeHarness({
        plannedApp: selected,
        onApply: (value) => {
          applied.push(value);
          calls.push("apply");
        },
        exec: () =>
          Effect.sync(() => {
            calls.push("prepare");
            return { exitCode: 0, stdout: "", stderr: "" };
          }),
        onPublish: (event) =>
          failProgress && event._tag === "task.complete"
            ? Effect.die(new TypeError("session progress failed"))
            : Effect.void,
      });
      const provider = await Effect.runPromise(harness.runtimeProviderRegistry.select());
      const original = worker.startDetachedAgentRelayWorker;
      const startWorker = spyOn(worker, "startDetachedAgentRelayWorker").mockImplementation((options) =>
        original({
          ...options,
          spawnWorker: relay.options.spawnWorker,
          isAlive: relay.options.isAlive,
          identify: relay.options.identify,
          terminateProcess: relay.options.terminateProcess,
        }),
      );
      const registered: string[] = [];
      const redaction = makeRedactionService();
      const target = {
        plan: selected,
        root: selected.root,
        app: { kind: "user" as const, id: selected.id, root: selected.root },
        landofile: literalTestLandofile(
          {
            name: selected.name,
            services: {},
            sshAgent: { mode: "host", socket: socketPath },
            gpgAgent: { forward: kind === "gpg", socket: socketPath },
          },
          selected.root,
        ),
      };
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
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
          Effect.provideService(ProcessRunner, {
            run: () => Effect.succeed({ exitCode: 0, stdout: socketPath, stderr: "" }),
            stream: () => Stream.empty,
            streamWithExit: () => {
              exports.push(generation);
              return Stream.make(
                { kind: "stdout" as const, chunk: new TextEncoder().encode(`keys-${generation}`) },
                { exitCode: failExport ? 2 : 0 },
              );
            },
          }),
          Effect.provideService(RedactionService, {
            ...redaction,
            registerValues: (values) =>
              redaction.registerValues(values).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    registered.push(...values);
                  }),
                ),
              ),
          }),
          Effect.provide(approvedAgentFixture(selected.root)),
          Effect.provide(harness.layer),
        );
      try {
        // Given a validated worker whose later preparation may fail on its first acquisition.
        if (failFirst) {
          failExport = kind === "gpg";
          failProgress = kind === "ssh";
          const failed = await Effect.runPromiseExit(run(startApp({}, target, { scope })));
          expect(Exit.isFailure(failed)).toBe(true);
          expect(relay.state.spawned).toBe(1);
          expect(relay.state.terminated).toBe(0);
          failExport = false;
          failProgress = false;
        }
        await Effect.runPromise(run(startApp({}, target)));
        const first = relay.state.ready;
        generation++;
        // When
        await Effect.runPromise(run(startApp({}, target)));
        generation++;
        await Effect.runPromise(run(rebuildApp({ services: [web.name] }, target)));
        // Then
        expect(relay.state.spawned).toBe(1);
        expect(relay.state.terminated).toBe(0);
        expect(relay.state.ready).toBe(first);
        expect(applied).toHaveLength(3);
        expect(registered).toEqual(Array.from({ length: failFirst ? 4 : 3 }, () => "secret-1"));
        expect(JSON.stringify(harness.events)).not.toContain("secret-1");
        if (kind === "gpg") {
          expect(exports).toEqual(failFirst ? [0, 0, 0, 1, 1, 2, 2] : [0, 0, 1, 1, 2, 2]);
          expect(calls).toEqual(["apply", "prepare", "apply", "prepare", "apply", "prepare"]);
          const keyring = join(
            makeLandoPaths({ userDataRoot: harness.userDataRoot }).agentRelayRunDir(
              "gpg",
              selected.id,
              selected.root,
            ),
            "keyring",
          );
          expect(await readFile(join(keyring, "pubring.gpg"), "utf8")).toBe("keys-2");
          expect(await readFile(join(keyring, "otrust.txt"), "utf8")).toBe("keys-2");
          failExport = true;
          const failure = await Effect.runPromise(run(startApp({}, target, { scope }).pipe(Effect.result)));
          expect(failure).toMatchObject({ _tag: "Failure", failure: { _tag: "GpgAgentUnavailableError" } });
          expect(relay.state.spawned).toBe(1);
          expect(relay.state.terminated).toBe(0);
        } else {
          failProgress = true;
          const failure = await Effect.runPromiseExit(run(startApp({}, target, { scope })));
          expect(Exit.isFailure(failure)).toBe(true);
          expect(relay.state.spawned).toBe(1);
          expect(relay.state.terminated).toBe(0);
        }
        await Effect.runPromise(Scope.close(scope, Exit.void));
        expect(relay.state.terminated).toBe(1);
        await Effect.runPromise(Scope.close(scope, Exit.void));
        expect(relay.state.terminated).toBe(1);
      } finally {
        startWorker.mockRestore();
        await Effect.runPromise(Scope.close(scope, Exit.void));
        gpgSource.mockRestore();
        sshSource.mockRestore();
        await relay.cleanup();
        await rm(harness.userDataRoot, { recursive: true, force: true });
      }
    },
  );
}
