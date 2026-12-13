import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSyncDriftError, FileSyncStartError, FileSyncStopError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  FileSyncSessionRef,
  type FileSyncSessionSpec,
  PortablePath,
  ServiceName,
} from "@lando/sdk/schema";
import { Cause, DateTime, Effect, Exit, type Scope, Stream } from "effect";

import {
  ENGINE_DISPLAY_NAME,
  ENGINE_ID,
  type FakeMutagenClient,
  MUTAGEN_FAKE_SENTINELS,
  makeFakeMutagenClient,
  makeFileSyncEngine,
  makeUnavailableMutagenClient,
  mutagenCapabilities,
  mutagenSessionName,
} from "../src/index.ts";

const APP_ROOT = AbsolutePath.make("/srv/apps/myapp");

const buildSpec = (
  overrides: Partial<{ mountKey: string; service: string; source: AbsolutePath }> = {},
): FileSyncSessionSpec => ({
  app: { kind: "user", id: AppId.make("myapp"), root: APP_ROOT },
  service: ServiceName.make(overrides.service ?? "web"),
  mountKey: overrides.mountKey ?? "src",
  source: overrides.source ?? APP_ROOT,
  target: { _tag: "volume", name: "lando-sync-src", path: PortablePath.make("/app") },
  mode: "two-way-safe",
  excludes: ["node_modules"],
});

const fakeEngine = (
  initialState: Parameters<typeof makeFakeMutagenClient>[0] = {},
): { engine: ReturnType<typeof makeFileSyncEngine>; client: FakeMutagenClient } => {
  const client = makeFakeMutagenClient(initialState);
  return { engine: makeFileSyncEngine({ client }), client };
};

const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));
const runScopedExit = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromiseExit(Effect.scoped(effect));

describe("@lando/file-sync-mutagen engine identity", () => {
  test("declares the required engine id, display name, and capability matrix", () => {
    const { engine } = fakeEngine();
    expect(engine.id).toBe(ENGINE_ID);
    expect(engine.displayName).toBe(ENGINE_DISPLAY_NAME);
    expect(engine.capabilities).toEqual(mutagenCapabilities);
    expect(engine.capabilities.modes).toEqual([
      "two-way-safe",
      "two-way-resolved",
      "one-way-safe",
      "one-way-replica",
    ]);
    expect(engine.capabilities.remoteAgentDeployment).toBe("auto");
    expect(engine.capabilities.exclusionPatterns).toBe(true);
    expect(engine.capabilities.conflictReporting).toBe(true);
    expect(engine.capabilities.progressReporting).toBe(true);
  });

  test("isAvailable resolves true when the client reports a version", async () => {
    const { engine } = fakeEngine({ version: "0.18.3" });
    expect(await Effect.runPromise(engine.isAvailable)).toBe(true);
  });

  test("isAvailable resolves false when the client fails (unavailable default)", async () => {
    const engine = makeFileSyncEngine({ client: makeUnavailableMutagenClient("not installed") });
    expect(await Effect.runPromise(engine.isAvailable)).toBe(false);
  });

  test("default engine (no options) is the unavailable fail-closed engine", async () => {
    const engine = makeFileSyncEngine();
    expect(await Effect.runPromise(engine.isAvailable)).toBe(false);
    const exit = await runScopedExit(engine.createSession(buildSpec()));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(FileSyncStartError);
      }
    }
  });

  test("exposes the durable app lifecycle only when the client implements every phase", async () => {
    expect(fakeEngine().engine.appLifecycle).toBeUndefined();
    const calls: string[] = [];
    const client = {
      ...makeFakeMutagenClient(),
      persistsAcrossProcesses: true,
      invalidateAppDrain: () =>
        Effect.sync(() => {
          calls.push("invalidate");
        }),
      drainApp: () =>
        Effect.sync(() => {
          calls.push("drain");
        }),
      disposeApp: () =>
        Effect.sync(() => {
          calls.push("dispose");
        }),
      completeAppDisposal: () =>
        Effect.sync(() => {
          calls.push("complete");
        }),
      disposalPhase: () =>
        Effect.sync(() => {
          calls.push("phase");
          return "active" as const;
        }),
    };
    const lifecycle = makeFileSyncEngine({ client }).appLifecycle;
    expect(lifecycle).toBeDefined();
    if (lifecycle === undefined) return;
    const app = buildSpec().app;
    expect(await Effect.runPromise(lifecycle.disposalPhase(app))).toBe("active");
    await Effect.runPromise(lifecycle.invalidateDrain(app));
    await Effect.runPromise(lifecycle.drain(app));
    await Effect.runPromise(lifecycle.dispose(app));
    await Effect.runPromise(lifecycle.completeDisposal(app));
    expect(calls).toEqual(["phase", "invalidate", "drain", "dispose", "complete"]);
  });

  test("setup is a Scope-typed no-op", async () => {
    const { engine } = fakeEngine();
    await runScoped(engine.setup({ force: false }));
    await runScoped(engine.setup({ force: true }));
  });
});

describe("@lando/file-sync-mutagen engine create / pause / resume / terminate", () => {
  test("createSession derives the deterministic Mutagen name and delegates to the client", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec();
    const expectedName = mutagenSessionName(spec);

    await runScoped(
      Effect.gen(function* () {
        const ref = yield* engine.createSession(spec);
        expect(ref).toBe(FileSyncSessionRef.make(expectedName));
        expect([...client.state.sessions.keys()]).toContain(expectedName);
        expect(client.state.calls.some((c) => c.op === "create" && c.name === expectedName)).toBe(true);
      }),
    );
  });

  test("createSession registers a scope finalizer that terminates the session", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ mountKey: "scope-cleanup" });
    const expectedName = mutagenSessionName(spec);

    await runScoped(
      Effect.gen(function* () {
        yield* engine.createSession(spec);
        const mid = client.state.sessions.get(expectedName);
        expect(mid?.status).toBe("running");
      }),
    );

    expect(client.state.sessions.has(expectedName)).toBe(false);
    expect(client.state.calls.some((c) => c.op === "terminate" && c.name === expectedName)).toBe(true);
  });

  test("scope close reports both tagged termination failures", async () => {
    const terminated: string[] = [];
    const client = makeFakeMutagenClient();
    const engine = makeFileSyncEngine({
      client: {
        ...client,
        terminate: (name) =>
          Effect.sync(() => {
            terminated.push(name);
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new FileSyncStopError({
                  engineId: ENGINE_ID,
                  sessionRef: name,
                  message: `Could not terminate ${name}`,
                  remediation:
                    "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
                }),
              ),
            ),
          ),
      },
    });
    const first = buildSpec({ mountKey: "scope-failure-a" });
    const second = buildSpec({ mountKey: "scope-failure-b" });
    const exit = await runScopedExit(
      Effect.gen(function* () {
        yield* engine.createSession(first);
        yield* engine.createSession(second);
      }),
    );
    expect(terminated.sort()).toEqual([mutagenSessionName(first), mutagenSessionName(second)].sort());
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const defects = Array.from(exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect));
      expect(defects).toHaveLength(2);
      expect(defects.every((error) => error instanceof FileSyncStopError)).toBe(true);
    }
  });

  test("closing a command scope leaves a persistent session for explicit app cleanup", async () => {
    const client = makeFakeMutagenClient();
    const engine = makeFileSyncEngine({ client: { ...client, persistsAcrossProcesses: true } });
    const spec = buildSpec({ mountKey: "durable-scope" });
    const expectedName = mutagenSessionName(spec);

    await runScoped(engine.createSession(spec));
    expect(client.state.sessions.has(expectedName)).toBe(true);
    expect(client.state.calls.some((call) => call.op === "terminate")).toBe(false);
    await Effect.runPromise(engine.terminateSession(FileSyncSessionRef.make(expectedName)));
    expect(client.state.sessions.has(expectedName)).toBe(false);
  });

  test("createSession rejects sources outside the app root with FileSyncStartError", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ source: AbsolutePath.make("/etc") });
    const exit = await runScopedExit(engine.createSession(spec));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(FileSyncStartError);
        expect((failure.value as FileSyncStartError).remediation).toContain("app root");
      }
    }
    expect(client.state.calls.some((c) => c.op === "create")).toBe(false);
  });

  test("createSession rejects lexical traversal outside the app root", async () => {
    for (const source of [
      AbsolutePath.make("/srv/apps/myapp/../outside"),
      AbsolutePath.make("/srv/apps/myapp/sub/../../outside"),
      AbsolutePath.make("/srv/apps/myapp2"),
    ]) {
      const { engine, client } = fakeEngine();
      const exit = await runScopedExit(engine.createSession(buildSpec({ source })));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(client.state.calls.some((c) => c.op === "create")).toBe(false);
    }
  });

  test("createSession accepts normalized POSIX and Windows children under the app root", async () => {
    const { engine, client } = fakeEngine();
    const posixSpec = buildSpec({
      mountKey: "posix-child",
      source: AbsolutePath.make("/srv/apps/myapp/src/.."),
    });
    const windowsSpec: FileSyncSessionSpec = {
      ...buildSpec({ mountKey: "windows-child" }),
      app: { kind: "user", id: AppId.make("winapp"), root: AbsolutePath.make("C:\\Users\\me\\app") },
      source: AbsolutePath.make("C:\\Users\\me\\app\\src"),
    };

    await runScoped(
      Effect.gen(function* () {
        yield* engine.createSession(posixSpec);
        yield* engine.createSession(windowsSpec);
      }),
    );

    expect(client.state.calls.some((c) => c.op === "create" && c.spec === posixSpec)).toBe(true);
    expect(client.state.calls.some((c) => c.op === "create" && c.spec === windowsSpec)).toBe(true);
  });

  test("createSession accepts a real dot-prefixed project subdirectory", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-sync-dot-data-"));
    const source = join(root, "..data");
    try {
      await mkdir(source);
      const { engine, client } = fakeEngine();
      const base = buildSpec();
      const spec = {
        ...base,
        app: { ...base.app, root: AbsolutePath.make(root) },
        source: AbsolutePath.make(source),
      };
      await runScoped(engine.createSession(spec));
      expect(client.state.calls.some((call) => call.op === "create" && call.spec === spec)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["/srv/apps/myapp", "/srv/apps/myapp/..data/files"],
    ["C:\\Users\\me\\app", "C:\\Users\\me\\app\\..data\\files"],
  ])("createSession accepts an ordinary dot-prefixed child of %s", async (root, source) => {
    const { engine, client } = fakeEngine();
    const base = buildSpec();
    const spec = {
      ...base,
      app: { ...base.app, root: AbsolutePath.make(root) },
      source: AbsolutePath.make(source),
    };
    await runScoped(engine.createSession(spec));
    expect(client.state.calls.some((call) => call.op === "create" && call.spec === spec)).toBe(true);
  });

  test("createSession rejects Windows traversal outside the app root", async () => {
    const { engine, client } = fakeEngine();
    const spec: FileSyncSessionSpec = {
      ...buildSpec({ mountKey: "windows-outside" }),
      app: { kind: "user", id: AppId.make("winapp"), root: AbsolutePath.make("C:\\Users\\me\\app") },
      source: AbsolutePath.make("C:\\Users\\me\\app\\..\\outside"),
    };

    const exit = await runScopedExit(engine.createSession(spec));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(client.state.calls.some((c) => c.op === "create")).toBe(false);
  });

  test("createSession surfaces FileSyncStartError when the client rejects (sentinel __REJECT__)", async () => {
    const { engine } = fakeEngine();
    const spec = buildSpec({ mountKey: MUTAGEN_FAKE_SENTINELS.rejectMountKey });
    const exit = await runScopedExit(engine.createSession(spec));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(FileSyncStartError);
      }
    }
  });

  test("pause + resume cycle is reflected in the status returned by listSessions", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ mountKey: "lifecycle" });
    const expectedName = mutagenSessionName(spec);

    await runScoped(
      Effect.gen(function* () {
        const ref = yield* engine.createSession(spec);

        let listed = yield* engine.listSessions({});
        expect(listed.find((info) => info.ref === ref)?.status).toBe("running");

        yield* engine.pauseSession(ref);
        listed = yield* engine.listSessions({});
        expect(listed.find((info) => info.ref === ref)?.status).toBe("paused");

        yield* engine.pauseSession(ref);
        listed = yield* engine.listSessions({});
        expect(listed.find((info) => info.ref === ref)?.status).toBe("paused");

        yield* engine.resumeSession(ref);
        listed = yield* engine.listSessions({});
        expect(listed.find((info) => info.ref === ref)?.status).toBe("running");

        yield* engine.terminateSession(ref);
        listed = yield* engine.listSessions({});
        expect(listed.find((info) => info.ref === ref)).toBeUndefined();

        yield* engine.terminateSession(ref);
      }),
    );

    expect(client.state.calls.filter((c) => c.op === "pause").length).toBeGreaterThanOrEqual(2);
    expect(client.state.calls.filter((c) => c.op === "terminate").length).toBeGreaterThanOrEqual(2);
    expect(client.state.sessions.has(expectedName)).toBe(false);
  });

  test("terminateSession surfaces FileSyncStopError on the __STOP_FAIL__ sentinel", async () => {
    const { engine } = fakeEngine();
    const exit = await Effect.runPromiseExit(
      engine.terminateSession(FileSyncSessionRef.make(MUTAGEN_FAKE_SENTINELS.stopFailRef)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(FileSyncStopError);
      }
    }
  });
});

describe("@lando/file-sync-mutagen engine listSessions status polling", () => {
  test("polls the underlying client on every call (no cached state)", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ mountKey: "polled" });

    await runScoped(
      Effect.gen(function* () {
        yield* engine.createSession(spec);
        const callsBefore = client.state.calls.filter((c) => c.op === "list").length;
        yield* engine.listSessions({});
        yield* engine.listSessions({});
        yield* engine.listSessions({});
        const callsAfter = client.state.calls.filter((c) => c.op === "list").length;
        expect(callsAfter - callsBefore).toBe(3);
      }),
    );
  });

  test("reflects out-of-band status mutations (errored) on the next poll", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ mountKey: "errored" });
    const expectedName = mutagenSessionName(spec);

    await runScoped(
      Effect.gen(function* () {
        const ref = yield* engine.createSession(spec);

        const beforeErr = yield* engine.listSessions({});
        expect(beforeErr.find((info) => info.ref === ref)?.status).toBe("running");

        client.markErrored(expectedName, "fake fault");

        const afterErr = yield* engine.listSessions({});
        const erroredInfo = afterErr.find((info) => info.ref === ref);
        expect(erroredInfo?.status).toBe("errored");
        expect(erroredInfo?.detail).toBe("fake fault");
      }),
    );
  });

  test("applies app / service / mountKey filters", async () => {
    const { engine } = fakeEngine();
    const webSpec = buildSpec({ service: "web", mountKey: "src" });
    const apiSpec = buildSpec({ service: "api", mountKey: "src" });

    await runScoped(
      Effect.gen(function* () {
        yield* engine.createSession(webSpec);
        yield* engine.createSession(apiSpec);

        const onlyWeb = yield* engine.listSessions({ service: ServiceName.make("web") });
        expect(onlyWeb.map((info) => info.service)).toEqual([ServiceName.make("web")]);

        const onlyApiByMount = yield* engine.listSessions({
          service: ServiceName.make("api"),
          mountKey: "src",
        });
        expect(onlyApiByMount.map((info) => info.service)).toEqual([ServiceName.make("api")]);

        const noneByApp = yield* engine.listSessions({
          app: { kind: "user", id: AppId.make("other-app"), root: APP_ROOT },
        });
        expect(noneByApp).toHaveLength(0);
      }),
    );
  });

  test("matches a session recorded under a realpath-equivalent app root", async () => {
    const { mkdtemp, realpath, rm, symlink } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-mutagen-root-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    const spec = {
      ...buildSpec(),
      app: { kind: "user" as const, id: AppId.make("myapp"), root: legacy },
      source: legacy,
    };
    const { engine } = fakeEngine({ initialSessions: [] });
    try {
      await runScoped(
        Effect.gen(function* () {
          yield* engine.createSession(spec);
          const listed = yield* engine.listSessions({
            app: { kind: "user", id: AppId.make("myapp"), root: canonical },
          });
          expect(listed).toHaveLength(1);
          expect(listed[0]?.app.root).toBe(legacy);
        }),
      );
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
    }
  });
});

describe("@lando/file-sync-mutagen engine streamEvents", () => {
  test("streams an info chunk for a normal session ref", async () => {
    const { engine } = fakeEngine();
    const stream = engine.streamEvents(FileSyncSessionRef.make("any-name"));
    const chunks = await Effect.runPromise(Stream.runCollect(stream));
    const arr = [...chunks];
    expect(arr.length).toBeGreaterThanOrEqual(1);
    expect(arr[0]?._tag).toBe("info");
  });

  test("surfaces FileSyncDriftError on the __CONFLICT__ sentinel", async () => {
    const { engine } = fakeEngine();
    const stream = engine.streamEvents(FileSyncSessionRef.make(MUTAGEN_FAKE_SENTINELS.conflictRef));
    const exit = await Effect.runPromiseExit(Stream.runCollect(stream));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(FileSyncDriftError);
      }
    }
  });
});

describe("@lando/file-sync-mutagen fake state surfaces metadata", () => {
  test("createSession records the spec + sets a fresh lastUpdatedAt timestamp", async () => {
    const { engine, client } = fakeEngine();
    const spec = buildSpec({ mountKey: "metadata" });
    await runScoped(
      Effect.gen(function* () {
        yield* engine.createSession(spec);
        const record = client.state.sessions.get(mutagenSessionName(spec));
        expect(record).toBeDefined();
        expect(record?.spec).toBe(spec);
        expect(record?.lastUpdatedAt).toBeDefined();
        if (record?.lastUpdatedAt !== undefined) {
          expect(DateTime.isDateTime(record.lastUpdatedAt)).toBe(true);
        }
      }),
    );
  });

  test("createSession passes spec.excludes verbatim to the client create call", async () => {
    const { engine, client } = fakeEngine();
    const excludes = ["node_modules", "vendor", ".git", "tmp"];
    const spec: FileSyncSessionSpec = {
      app: { kind: "user", id: AppId.make("myapp"), root: APP_ROOT },
      service: ServiceName.make("web"),
      mountKey: "app-mount",
      source: APP_ROOT,
      target: {
        _tag: "volume",
        name: "lando-sync-app-mount",
        path: PortablePath.make("/app"),
      },
      mode: "two-way-safe",
      excludes,
    };
    await runScoped(engine.createSession(spec));
    const createCall = client.state.calls.find((c) => c.op === "create");
    expect(createCall).toBeDefined();
    if (createCall?.op === "create") {
      expect(createCall.spec.excludes).toEqual(excludes);
    }
  });
});
