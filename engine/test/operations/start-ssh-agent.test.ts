import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { SshAgentTransportError } from "@lando/sdk/errors";
import type { MessageWarnEvent } from "@lando/sdk/events";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { EventService, PathsService, SshService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect } from "effect";
import * as operation from "../../src/operations/start-ssh-agent.ts";
import * as LandoEventService from "../../src/services/event-service.ts";
import * as relayWorker from "../../src/subsystems/ssh-agent/detached-worker.ts";
import type { AgentRelaySession } from "../../src/subsystems/ssh-agent/session.ts";

const app = { kind: "user" as const, id: "demo", root: AbsolutePath.make("/app/demo") };
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  source: "test",
  runtime: 4 as const,
};
const plan: AppPlan = {
  id: AppId.make(app.id),
  name: app.id,
  slug: app.id,
  root: app.root,
  provider: ProviderId.make("lando"),
  services: {
    [ServiceName.make("web")]: {
      name: ServiceName.make("web"),
      type: "lando",
      provider: ProviderId.make("lando"),
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: { "@lando/core/ssh-agent": { mode: "sidecar" } },
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};
const capabilities = {
  ...TestRuntimeProvider.capabilities,
  agentSocket: { delivery: "bind-directory" as const },
};
const run = <A, E>(effect: Effect.Effect<A, E, EventService | PathsService | PrivateFileAccessService>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(LandoEventService.layer),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.provideService(PathsService, makeLandoPaths({ platform: "linux" })),
    ),
  );

test("skips when no service carries lando.ssh-agent", async () => {
  // Given / When
  const result = await run(
    operation.withStartedSshAgent(
      { ...plan, services: {} },
      app,
      {},
      { mode: "host" },
      { use: Effect.succeed },
    ),
  );
  // Then
  expect(result.services).toEqual({});
});

test("global app plan is never overlaid", async () => {
  // Given / When
  const globalPlan = { ...plan, id: AppId.make("global") };
  const result = await run(
    operation.withStartedSshAgent(globalPlan, app, {}, { mode: "host" }, { use: Effect.succeed }),
  );
  // Then
  expect(result).toEqual(globalPlan);
});

test("fails SshAgentUnavailableError capability-missing before provider apply", async () => {
  // Given
  let applied = false;
  // When
  const result = await run(
    Effect.result(
      operation.withStartedSshAgent(
        plan,
        app,
        {},
        { mode: "host" },
        {
          use: () =>
            Effect.sync(() => {
              applied = true;
            }),
        },
      ),
    ),
  );
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "SshAgentUnavailableError", reason: "capability-missing" },
  });
  expect(applied).toBe(false);
});

for (const [label, caps, reason] of [
  ["a provider lacking agentSocket", {}, "capability-missing"],
  ["sidecar not running", capabilities, "sidecar-not-running"],
] as const) {
  test(`sidecar mode with ${label} starts without the overlay and warns`, async () => {
    // Given
    const warnings: MessageWarnEvent[] = [];
    // When
    const result = await run(
      Effect.gen(function* () {
        const events = yield* EventService;
        const result = yield* operation.withStartedSshAgent(
          plan,
          app,
          caps,
          { mode: "sidecar" },
          { use: Effect.succeed },
        );
        warnings.push(...(yield* events.query("message.warn")));
        return result;
      }),
    );
    // Then
    expect(result.services[ServiceName.make("web")]?.mounts).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_SSH_AGENT_UNAVAILABLE",
      context: { phase: "start", error: "SshAgentUnavailableError", reason },
      remediation: expect.any(String),
    });
    expect(warnings[0]?.body).toContain(reason);
  });
}

test("dangling SSH_AUTH_SOCK with a live 1Password agent publishes an info note", async () => {
  // Given a dangling env socket and a live 1Password agent.
  const root = await mkdtemp(join(tmpdir(), "ssh-agent-info-dangling-"));
  const dangling = join(root, "gone.sock");
  const password = join(root, ".1password", "agent.sock");
  await mkdir(join(root, ".1password"));
  await symlink(join(root, "absent"), dangling);
  const server = createServer((socket) =>
    socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(password, resolve);
  });
  try {
    // When host-mode discovery selects 1Password.
    const notes: string[] = [];
    const upstream = await run(
      Effect.gen(function* () {
        const events = yield* EventService;
        const result = yield* operation.resolveSshAgentUpstream({
          appId: plan.id,
          intent: { mode: "host" },
          platform: "linux",
          env: { SSH_AUTH_SOCK: dangling },
          home: root,
        });
        notes.push(...(yield* events.query("message.info")).map((event) => event.body));
        return result;
      }),
    );
    // Then the selected path is 1Password and start info names the dangling env socket.
    expect(upstream).toMatchObject({ source: "1password", path: password, _tag: "unix" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("no longer exists");
    expect(notes[0]).toContain("1Password");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("a Windows provider hint cannot change host agent discovery or relay filesystem paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "ssh-agent-host-paths-"));
  const socketPath = join(root, "agent.sock");
  const server = createServer((socket) =>
    socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const spawn = spyOn(relayWorker, "startDetachedAgentRelayWorker").mockReturnValue(
    Effect.succeed({
      appId: app.id,
      sessionId: "host-paths",
      kind: "ssh",
      socketName: "agent.sock",
      mount: { _tag: "bind-directory", directory: AbsolutePath.make(root) },
      close: async () => undefined,
      closed: Promise.resolve(),
    }),
  );
  try {
    const paths = makeLandoPaths({ userDataRoot: root, platform: "linux" });
    const result = await run(
      operation
        .startSshAgentSession(
          plan,
          app,
          capabilities,
          { mode: "host" },
          {
            platform: "win32",
            env: { SSH_AUTH_SOCK: socketPath },
            home: root,
          },
        )
        .pipe(Effect.provideService(PathsService, paths)),
    );
    expect(result?.sessionId).toBe("host-paths");
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({
      upstream: { _tag: "unix", path: socketPath },
      delivery: "bind-directory",
      paths: { ...paths.roots, platform: "linux" },
    });
  } finally {
    spawn.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("host mode with no agent fails host-agent-not-found and never spawns a worker", async () => {
  // Given / When
  const result = await run(
    Effect.result(
      operation.startSshAgentSession(
        plan,
        app,
        capabilities,
        { mode: "host" },
        {
          env: {},
          home: "/missing-host-agent-home",
          exists: async () => false,
          runGpgconf: async () => undefined,
        },
      ),
    ),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "host-agent-not-found" } });
});

test("sidecar mode uses SshService.getAgentSocket as upstream", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "agent-upstream-"));
  const socketPath = join(root, "agent.sock");
  const server = createServer((socket) =>
    socket.once("data", () => socket.end(Buffer.from([0, 0, 0, 5, 12, 0, 0, 0, 0]))),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const requested: string[] = [];
  try {
    // When
    const upstream = await run(
      operation
        .resolveSshAgentUpstream({ appId: plan.id, intent: { mode: "sidecar" }, platform: "linux" })
        .pipe(
          Effect.provideService(SshService, {
            id: "sidecar",
            setup: () => Effect.void,
            getAgentSocket: (appId) => {
              requested.push(appId);
              return Effect.succeed({ appId, socketPath });
            },
          }),
        ),
    );
    // Then
    expect(upstream).toEqual({ _tag: "unix", path: socketPath });
    expect(requested).toEqual([plan.id]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

for (const failure of [false, true]) {
  test(`use ${failure ? "failure" : "success"} retains the detached session`, async () => {
    // Given
    let closed = 0;
    const session: AgentRelaySession = {
      appId: app.id,
      sessionId: "test",
      kind: "ssh",
      socketName: "agent.sock",
      mount: { _tag: "volume", volume: "agent" },
      close: async () => {
        closed++;
      },
      closed: Promise.resolve(),
    };
    // When
    await run(
      Effect.result(
        operation.withStartedSshAgent(
          plan,
          app,
          capabilities,
          { mode: "host" },
          {
            startSession: () => Effect.succeed(session),
            use: (overlaid) => (failure ? Effect.fail("apply") : Effect.succeed(overlaid)),
          },
        ),
      ),
    );
    // Then
    expect(closed).toBe(0);
  });
}

test.each(["sidecar", "host"] as const)(
  "%s mode handles relay failure according to its failure policy",
  async (mode) => {
    // Given
    let applied = false;
    const error = new SshAgentTransportError({
      message: "Bridge failed",
      stage: "bridge",
      remediation: "Repair bridge",
    });
    // When
    const result = await run(
      Effect.result(
        operation.withStartedSshAgent(
          plan,
          app,
          capabilities,
          { mode },
          {
            startSession: () => Effect.fail(error),
            use: () =>
              Effect.sync(() => {
                applied = true;
              }),
          },
        ),
      ),
    );
    // Then
    expect(applied).toBe(mode === "sidecar");
    expect(result._tag).toBe(mode === "sidecar" ? "Success" : "Failure");
  },
);

test("host start retains the dangling env diagnostic when no fallback answers", async () => {
  const root = await mkdtemp(join(tmpdir(), "ssh-start-dangling-"));
  const dangling = join(root, "gone.sock");
  await symlink(join(root, "absent"), dangling);
  try {
    const result = await run(
      Effect.result(
        operation.resolveSshAgentUpstream({
          appId: plan.id,
          intent: { mode: "host" },
          platform: "linux",
          env: { SSH_AUTH_SOCK: dangling },
          home: root,
        }),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { mode: "host", reason: "env-socket-dangling", socketPath: dangling },
    });
    if (result._tag !== "Failure") throw new Error("expected failure");
    expect(result.failure.remediation).toContain("Open a new terminal");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
