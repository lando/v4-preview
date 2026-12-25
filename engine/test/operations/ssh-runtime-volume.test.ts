import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { GlobalAppError, SshError } from "@lando/sdk/errors";
import type { MessageWarnEvent } from "@lando/sdk/events";
import { AbsolutePath, AppId, type AppPlanBase, ProviderId, ServiceName } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import {
  EventService,
  GlobalAppService,
  PathsService,
  RuntimeProviderRegistry,
  SshService,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { projectStartOverlays } from "../../src/operations/start-overlays.ts";
import {
  answeringSidecarVolume,
  projectSshAgentOverlay,
  resolveSshAgentUpstream,
  withStartedSshAgent,
} from "../../src/operations/start-ssh-agent.ts";
import { startSshSidecar } from "../../src/operations/start-ssh-sidecar.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import { globalPlanAt } from "../../src/testing/global-teardown.ts";

const testPaths = makeLandoPaths();
const runWithPaths = <A, E>(effect: Effect.Effect<A, E, PathsService>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(PathsService, testPaths)));

const plan = makeAppPlanFixture({
  id: AppId.make("demo"),
  name: "demo",
  slug: "demo",
  root: AbsolutePath.make("/app/demo"),
  provider: ProviderId.make("lando"),
  primaryService: undefined,
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      type: "lando",
      provider: ProviderId.make("lando"),
      extensions: { "@lando/core/ssh-agent": { mode: "sidecar" } },
    }),
  },
});
const app = { kind: "user" as const, id: "demo", root: plan.root };
const capabilities = { agentSocket: { delivery: "guest-bridge" as const } };
const globalApp = GlobalAppService.of({
  id: "global",
  root: Effect.succeed(AbsolutePath.make("/global")),
  paths: Effect.succeed({
    root: AbsolutePath.make("/global"),
    distLandofile: AbsolutePath.make("/global/.lando.dist.yml"),
    userLandofile: AbsolutePath.make("/global/.lando.yml"),
  }),
  ensureRoot: Effect.void,
  ensureRunning: () => Effect.succeed([]),
  ensureUserLandofile: Effect.succeed({ path: AbsolutePath.make("/global/.lando.yml"), created: false }),
  regenerateDist: () =>
    Effect.succeed({
      path: AbsolutePath.make("/global/.lando.dist.yml"),
      status: "unchanged",
      serviceIds: [],
    }),
  providerId: Effect.succeed(ProviderId.make("lando")),
});
const ssh = {
  id: "sidecar",
  setup: () => Effect.void,
  getAgentSocket: (appId: AppId) =>
    Effect.succeed({ appId, socketPath: "/missing-host-agent.sock", runtimeVolume: "plugin-owned-agent" }),
};
const appliedGlobal = globalPlanAt(AbsolutePath.make("/global"), {
  kind: "command",
  command: ["check-agent"],
  timeoutSeconds: 5,
  intervalSeconds: 1,
  retries: 1,
});
const registry = (state: "running" | "exited", selected: string[], providerId = appliedGlobal.provider) =>
  makeTestRuntimeProviderRegistry({
    appliedStateInventory: () => Effect.succeed({ plans: [appliedGlobal], unreadable: [] }),
    readAppliedPlanStrict: () => Effect.succeed(appliedGlobal),
    resolveAppliedPlan: () => Effect.succeed({ ...appliedGlobal, provider: providerId }),
    list: Effect.succeed([providerId]),
    select: (selectedPlan?: AppPlanBase | ProviderId) => {
      selected.push(String(typeof selectedPlan === "string" ? selectedPlan : selectedPlan?.provider));
      return Effect.succeed({
        ...TestRuntimeProvider,
        id: providerId,
        inspect: () =>
          Effect.succeed({
            app: AppId.make("global"),
            service: ServiceName.make("ssh-agent"),
            providerId,
            status: state,
            publications: { status: "unknown" as const },
          }),
        exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      });
    },
  });

/** An agent that lists no identities, or one that accepts a connection and never answers. */
const listen = async (path: string, agent: "answers" | "silent") => {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", () => {
      if (agent === "answers") socket.write(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

test("a real operation leaves agent forwarding open, whatever a preview could establish", async () => {
  const prepared = {
    sshIntent: { mode: "sidecar" },
    gpgIntent: { forward: false },
    debuggerHost: undefined,
  } as const;
  const provider = {
    ...TestRuntimeProvider,
    capabilities: { ...TestRuntimeProvider.capabilities, ...capabilities },
  };
  const project = (agents?: { readonly sshVolume: string }) =>
    runWithPaths(projectStartOverlays(plan, app, prepared, provider, agents)).then(({ open }) => open.web);
  expect(await project()).toContain("agent-forwarding");
  expect((await project({ sshVolume: "plugin-owned-agent" })) ?? []).not.toContain("agent-forwarding");
});

test("Docker app uses the runtime volume when the global app is realized on Docker", async () => {
  const selected: string[] = [];
  const upstream = await runWithPaths(
    resolveSshAgentUpstream({
      appId: plan.id,
      provider: ProviderId.make("docker"),
      intent: { mode: "sidecar" },
    }).pipe(
      Effect.provideService(SshService, ssh),
      Effect.provideService(GlobalAppService, {
        ...globalApp,
        providerId: Effect.succeed(ProviderId.make("docker")),
      }),
      Effect.provideService(
        RuntimeProviderRegistry,
        registry("running", selected, ProviderId.make("docker")),
      ),
      Effect.provide(LandoEventService.layer),
    ),
  );
  expect(upstream).toEqual({ _tag: "volume", volume: "plugin-owned-agent" });
  expect(selected).toEqual(["docker"]);
});

test("global placement failure keeps its reason and remediation in the sidecar error", async () => {
  // Given
  const remediation = "Remove the duplicate global app realization, then retry.";
  // When
  const failure = await runWithPaths(
    resolveSshAgentUpstream({
      appId: plan.id,
      provider: ProviderId.make("docker"),
      intent: { mode: "sidecar" },
    }).pipe(
      Effect.provideService(SshService, ssh),
      Effect.provideService(GlobalAppService, {
        ...globalApp,
        providerId: Effect.fail(
          new GlobalAppError({ message: "Ambiguous global placement.", operation: "placement", remediation }),
        ),
      }),
      Effect.provideService(RuntimeProviderRegistry, registry("running", [])),
      Effect.provide(LandoEventService.layer),
      Effect.flip,
    ),
  );
  // Then
  expect(failure).toMatchObject({ _tag: "SshAgentUnavailableError", mode: "sidecar", remediation });
  expect(failure.message).toContain("Ambiguous global placement.");
});

test.each(["win32", "linux", "darwin"] as const)(
  "managed sidecar on %s uses the plugin volume without host probing or worker services",
  async (platform) => {
    // Given
    const selected: string[] = [];
    let setups = 0;
    const warnings: MessageWarnEvent[] = [];
    // When
    const session = await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* EventService;
        const overlaid = yield* withStartedSshAgent(
          plan,
          app,
          capabilities,
          { mode: "sidecar" },
          { use: Effect.succeed },
        );
        warnings.push(...(yield* events.query("message.warn")));
        return overlaid;
      }).pipe(
        Effect.provideService(SshService, {
          ...ssh,
          setup: () =>
            Effect.sync(() => {
              setups++;
            }),
        }),
        Effect.provideService(RuntimeProviderRegistry, registry("running", selected)),
        Effect.provideService(GlobalAppService, globalApp),
        Effect.provideService(PathsService, makeLandoPaths({ platform })),
        Effect.provide(LandoEventService.layer),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );
    // Then
    expect(session.services[ServiceName.make("web")]?.environment.SSH_AUTH_SOCK).toBeDefined();
    expect(session.services[ServiceName.make("web")]?.mounts).toContainEqual(
      expect.objectContaining({ type: "volume", store: "plugin-owned-agent", readOnly: true }),
    );
    expect(setups).toBe(0);
    expect(selected).toEqual(["lando"]);
    expect(warnings).toEqual([]);
  },
);

test.each([
  { state: "running", agent: "answers", settled: true },
  { state: "running", agent: "silent", settled: false },
  { state: "exited", agent: "answers", settled: false },
] as const)(
  "a preview knows the agent volume only while the sidecar's agent answers, and starts nothing: $state, $agent",
  async ({ state, agent, settled }) => {
    const directory = await mkdtemp(join(tmpdir(), "lando-ssh-preview-"));
    const socketPath = join(directory, "agent.sock");
    await using _server = await listen(socketPath, agent);
    const base = registry(state, []);
    const projected = await runWithPaths(
      answeringSidecarVolume(plan, { mode: "sidecar" }).pipe(
        Effect.flatMap((volume) => projectSshAgentOverlay(plan, app, capabilities, volume)),
        Effect.provideService(SshService, {
          ...ssh,
          getAgentSocket: (appId: AppId) =>
            Effect.succeed({ appId, socketPath, runtimeVolume: "plugin-owned-agent" }),
          setup: () => Effect.die("the preview started the sidecar"),
        }),
        Effect.provideService(GlobalAppService, globalApp),
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base,
            select: (input) =>
              base.select(input).pipe(
                Effect.map((provider) => ({
                  ...provider,
                  exec: () => Effect.die("the preview ran a command in the sidecar"),
                })),
              ),
          }),
        ),
      ),
    );
    await rm(directory, { recursive: true });
    expect(projected.settled).toBe(settled);
    expect(projected.plan.services[ServiceName.make("web")]?.mounts).toContainEqual(
      expect.objectContaining({
        type: "volume",
        store: settled ? "plugin-owned-agent" : "unsettled",
      }),
    );
  },
);

test("stopped sidecar warns and leaves the app without an overlay", async () => {
  // Given
  const warnings: MessageWarnEvent[] = [];
  let setups = 0;
  // When
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      const result = yield* withStartedSshAgent(
        plan,
        app,
        capabilities,
        { mode: "sidecar" },
        { use: Effect.succeed },
      );
      warnings.push(...(yield* events.query("message.warn")));
      return result;
    }).pipe(
      Effect.provideService(SshService, {
        ...ssh,
        setup: () =>
          Effect.sync(() => {
            setups++;
          }),
      }),
      Effect.provideService(RuntimeProviderRegistry, registry("exited", [])),
      Effect.provideService(GlobalAppService, globalApp),
      Effect.provideService(PathsService, makeLandoPaths({ platform: "linux" })),
      Effect.provide(LandoEventService.layer),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );
  // Then
  expect(warnings).toHaveLength(1);
  expect(result.services[ServiceName.make("web")]?.mounts).toEqual([]);
  expect(result.stores).toEqual([]);
  expect(setups).toBe(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_SSH_AGENT_UNAVAILABLE",
    context: { phase: "start", error: "SshAgentUnavailableError", reason: "sidecar-not-running" },
  });
  expect(warnings[0]?.body).toContain("The SSH agent sidecar stopped before its agent answered.");
  expect(warnings[0]?.remediation).toContain("global:logs --service ssh-agent");
});

test.each(["docker", "podman", "missing-volume"])(
  "%s refuses an unavailable sidecar delivery",
  async (provider) => {
    // Given
    const selected: string[] = [];
    const service =
      provider === "missing-volume"
        ? {
            ...ssh,
            getAgentSocket: (appId: AppId) =>
              Effect.succeed({ appId, socketPath: "/missing-host-agent.sock" }),
          }
        : ssh;
    // When
    const result = await runWithPaths(
      Effect.result(
        resolveSshAgentUpstream({
          appId: plan.id,
          provider: ProviderId.make(provider === "missing-volume" ? "lando" : provider),
          intent: { mode: "sidecar" },
        }),
      ).pipe(
        Effect.provideService(SshService, {
          ...service,
          setup: () =>
            Effect.fail(
              new SshError({
                sshId: "sidecar",
                message: "offline",
                remediation:
                  "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
              }),
            ),
        }),
        Effect.provideService(RuntimeProviderRegistry, registry("running", selected)),
        Effect.provideService(GlobalAppService, globalApp),
        Effect.provide(LandoEventService.layer),
      ),
    );
    // Then
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "sidecar-not-running" } });
    expect(selected).toEqual(provider === "missing-volume" ? ["lando"] : []);
  },
);

test("host-socket path stops waiting when the started sidecar exits", async () => {
  // Given
  let setups = 0;
  // When
  const result = await runWithPaths(
    Effect.result(
      resolveSshAgentUpstream({
        appId: plan.id,
        provider: ProviderId.make("docker"),
        intent: { mode: "sidecar" },
      }),
    ).pipe(
      Effect.provideService(SshService, {
        ...ssh,
        setup: () =>
          Effect.sync(() => {
            setups++;
          }),
      }),
      Effect.provideService(RuntimeProviderRegistry, registry("exited", [])),
      Effect.provideService(GlobalAppService, globalApp),
      Effect.provide(LandoEventService.layer),
    ),
  );
  // Then
  expect(setups).toBe(1);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "sidecar-not-running",
      detail: "SSH agent sidecar container status: exited.",
      message:
        "The SSH agent sidecar stopped before its agent answered. Last probe failure: SSH agent sidecar container status: exited.",
    },
  });
});

test("stopped sidecar starts once and forwards after delayed readiness with task progress", async () => {
  // Given
  let setups = 0;
  let probes = 0;
  const providerRegistry = registry("running", []);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      // When
      const fiber = yield* Effect.forkChild(
        withStartedSshAgent(plan, app, capabilities, { mode: "sidecar" }, { use: Effect.succeed }),
      );
      yield* TestClock.adjust("2 seconds");
      const overlaid = yield* Fiber.join(fiber);
      return {
        overlaid,
        warnings: yield* events.query("message.warn"),
        trees: yield* events.query("task.tree.start"),
      };
    }).pipe(
      Effect.provideService(SshService, {
        ...ssh,
        setup: () =>
          Effect.sync(() => {
            setups++;
          }),
      }),
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          base: providerRegistry,
          select: (input) =>
            providerRegistry.select(input).pipe(
              Effect.map((provider) => ({
                ...provider,
                inspect: (target: Parameters<typeof provider.inspect>[0]) =>
                  provider.inspect(target).pipe(
                    Effect.map((service) => ({
                      app: service.app,
                      service: service.service,
                      providerId: service.providerId,
                      publications: service.publications,
                      status: setups === 0 ? ("exited" as const) : ("running" as const),
                    })),
                  ),
                exec: () => Effect.sync(() => ({ exitCode: ++probes < 3 ? 2 : 0, stdout: "", stderr: "" })),
              })),
            ),
        }),
      ),
      Effect.provideService(PathsService, makeLandoPaths({ platform: "linux" })),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.provide(LandoEventService.layer),
      Effect.provide(TestClock.layer()),
      Effect.provideService(GlobalAppService, globalApp),
    ),
  );
  // Then
  expect(setups).toBe(1);
  expect(result.overlaid.services[ServiceName.make("web")]?.environment.SSH_AUTH_SOCK).toBeDefined();
  expect(result.warnings).toEqual([]);
  expect(result.trees).toContainEqual(expect.objectContaining({ parentId: "start-ssh-sidecar-demo" }));
});

test.each([
  "SSH agent sidecar could not start: registry denied super-secret",
  "Registry denied super-secret",
])("setup failure preserves the redacted cause: %s", async (message) => {
  // Given
  const redactor = createRedactor("secrets", { values: ["super-secret"] });
  // When
  const warnings = await Effect.runPromise(
    Effect.gen(function* () {
      const events = yield* EventService;
      yield* withStartedSshAgent(plan, app, capabilities, { mode: "sidecar" }, { use: Effect.succeed });
      return yield* events.query("message.warn");
    }).pipe(
      Effect.provideService(SshService, {
        ...ssh,
        setup: () =>
          Effect.fail(
            new SshError({
              sshId: "sidecar",
              message,
              remediation:
                "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
            }),
          ),
      }),
      Effect.provideService(RuntimeProviderRegistry, registry("exited", [])),
      Effect.provideService(GlobalAppService, globalApp),
      Effect.provideService(RedactionService, {
        registerValues: () => Effect.void,
        payloadValues: () => Effect.succeed(() => ({ substring: ["super-secret"], wholeToken: [] })),
        forProfile: () => Effect.succeed(redactor),
      }),
      Effect.provideService(PathsService, makeLandoPaths({ platform: "linux" })),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.provide(LandoEventService.layer),
    ),
  );
  // Then
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_SSH_AGENT_UNAVAILABLE",
    context: { phase: "start", error: "SshAgentUnavailableError", reason: "sidecar-not-running" },
  });
  expect(warnings[0]?.body).toContain(`starting without it. ${redactor.redactString(message)}.`);
  expect(warnings[0]?.remediation).toContain("lando restart");
  expect(warnings[0]?.remediation).not.toContain("lando setup");
  expect(`${warnings[0]?.body} ${warnings[0]?.remediation ?? ""}`).not.toContain("super-secret");
});

test.each([false, true])(
  "sidecar failure includes a redacted cause without RedactionService, setup failure=%s",
  async (setupFails) => {
    // Given a secret-bearing setup or readiness failure without a redaction service.
    const secret = "sidecar-fallback-secret-value";
    const previous = process.env.LANDO_TEST_SIDECAR_TOKEN;
    process.env.LANDO_TEST_SIDECAR_TOKEN = secret;
    const providerRegistry = registry("running", []);
    try {
      // When the actual sidecar start operation fails.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            startSshSidecar(
              { appId: plan.id },
              {
                ...ssh,
                setup: () =>
                  setupFails
                    ? Effect.fail(
                        new SshError({
                          sshId: "sidecar",
                          message: `setup denied ${secret}`,
                          remediation:
                            "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
                        }),
                      )
                    : Effect.void,
              },
              { _tag: "volume", volume: "agent" },
            ).pipe(Effect.result),
          );
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: providerRegistry,
              select: (input) =>
                providerRegistry.select(input).pipe(
                  Effect.map((provider) => ({
                    ...provider,
                    exec: () => Effect.succeed({ exitCode: 2, stdout: "", stderr: `exec denied ${secret}` }),
                  })),
                ),
            }),
          ),
          Effect.provideService(GlobalAppService, globalApp),
          Effect.provideService(PathsService, makeLandoPaths()),
          Effect.provide(LandoEventService.layer),
          Effect.provide(TestClock.layer()),
        ),
      );
      // Then callers receive the redacted diagnostic and readiness also carries structured detail.
      if (result._tag !== "Failure") throw new TypeError("expected sidecar failure");
      expect(result.failure.message).not.toContain(secret);
      expect(result.failure.message).toContain("denied [redacted]");
      if (!setupFails) {
        expect(result.failure).toMatchObject({
          detail: "SSH readiness command exited with code 2. exec denied [redacted]",
        });
        expect(result.failure.message).toContain("30 seconds. Last probe failure:");
      }
    } finally {
      process.env.LANDO_TEST_SIDECAR_TOKEN = previous;
    }
  },
);
