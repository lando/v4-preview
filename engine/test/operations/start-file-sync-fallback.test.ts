import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { containerHostConfigFragment } from "@lando/container-runtime/plan";
import {
  EventError,
  FileSyncDriftError,
  FileSyncStartError,
  FileSyncStopError,
  ProviderUnavailableError,
} from "@lando/sdk/errors";
import {
  AbsoluteContainerPath,
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
  fileSyncVolumeName,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { ProgressEmitter } from "@lando/sdk/task-progress";
import { TestFileSyncEngine, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Exit, Fiber, Option, Result, Schema, Scope } from "effect";
import { readJournal, readPendingAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import { resolveFileSyncMountPlan } from "../../src/operations/file-sync-plan.ts";
import { startApp } from "../../src/operations/start.ts";
import { startFileSyncSessions } from "../../src/operations/start-file-sync.ts";
import { provideFileSyncEngine } from "../file-sync-engine.ts";
import { makeHarness, plan, runStart, web } from "./start-progress-topology-support.ts";

const acceleratedService: ServicePlan = makeServicePlanFixture({
  ...web,
  mounts: [
    {
      type: "bind",
      role: "app",
      source: plan.root,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      excludes: ["node_modules", "vendor"],
      includes: ["vendor"],
      mountKey: "app-mount",
    },
    {
      type: "bind",
      source: "/host/extra",
      target: PortablePath.make("/extra"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "mount-0",
    },
  ],
});

const acceleratedPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: acceleratedService },
  fileSync: [
    {
      engineId: "mutagen",
      session: {
        app: { kind: "user", id: plan.id, root: plan.root },
        service: web.name,
        mountKey: "app-mount",
        source: plan.root,
        target: { _tag: "volume", name: "test-start-web-app-mount", path: PortablePath.make("/app") },
        mode: "two-way-safe",
        excludes: ["node_modules", ".git"],
      },
    },
    {
      engineId: "mutagen",
      session: {
        app: { kind: "user", id: plan.id, root: plan.root },
        service: web.name,
        mountKey: "mount-0",
        source: AbsolutePath.make("/host/extra"),
        target: { _tag: "volume", name: "test-start-web-mount-0", path: PortablePath.make("/extra") },
        mode: "two-way-safe",
        excludes: [".git"],
      },
    },
  ],
  primaryService: plan.primaryService,
});

const routedAcceleratedPlan: AppPlan = makeAppPlanFixture({
  ...acceleratedPlan,
  routes: [
    {
      hostname: "web.test-start.lndo.site",
      priority: 2,
      scheme: "https",
      service: web.name,
      endpoint: 3000,
      backend: { service: web.name, protocol: "http", port: 3000 },
    },
  ],
  primaryService: acceleratedPlan.primaryService,
});

const expectRetainedStart = async (harness: ReturnType<typeof makeHarness>, cause: Cause.Cause<unknown>) => {
  const failures = Array.from(cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error));
  expect(failures.length).toBeGreaterThan(0);
  expect(
    failures.some(
      (failure) =>
        failure instanceof FileSyncStartError &&
        failure.message.includes("cannot roll back prepared accelerated sync targets"),
    ),
  ).toBe(false);
  const journals = Array.from(harness.stateStore.snapshot()).filter(
    ([path]) => basename(dirname(path)) === "accelerated-starts",
  );
  expect(journals).toHaveLength(1);
  const journal = journals[0];
  if (journal === undefined) throw new Error("Expected saved journal");
  const [path, bytes] = journal;
  expect(isAbsolute(path)).toBe(true);
  const saved = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ phase: Schema.String }) })),
  )(new TextDecoder().decode(bytes));
  expect(["preparing", "sessions-ready", "apply-intent"]).toContain(saved.data.phase);
  const pending = await Effect.runPromise(
    readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
      Effect.provide(harness.stateStore.layer),
    ),
  );
  expect(String(pending?.phase)).toBe(saved.data.phase);
};

describe("file-sync mount realization before provider apply", () => {
  test("retains acceleration when storage-only overlays have complete sync coverage", async () => {
    // Given a storage-only node_modules overlay covered by the existing session.
    const service: ServicePlan = makeServicePlanFixture({
      ...acceleratedService,
      mounts: [
        {
          type: "bind",
          role: "app",
          source: plan.root,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          excludes: [],
          includes: [],
          mountKey: "app-mount",
        },
        {
          type: "volume",
          store: "dependencies",
          target: PortablePath.make("/app/node_modules"),
          readOnly: false,
        },
        ...acceleratedService.mounts.filter((mount) => !(mount.type === "bind" && mount.role === "app")),
      ],
    });
    const planned: AppPlan = makeAppPlanFixture({
      ...acceleratedPlan,
      services: { [web.name]: service },
      primaryService: acceleratedPlan.primaryService,
    });
    // When checking coverage with an available engine.
    const realized = await Effect.runPromise(
      resolveFileSyncMountPlan(planned).pipe(
        provideFileSyncEngine({
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
        }),
      ),
    );
    // Then the service is not downgraded to an ordinary bind.
    expect(realized).toBe(planned);
  });

  test("unavailable planned adapter fails before provider apply without ordinary fallback", async () => {
    const applied: AppPlan[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(false) },
      onApply: (next) => applied.push(next),
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toBeInstanceOf(FileSyncStartError);
    expect(applied).toEqual([]);
    expect(harness.events.filter((event) => event._tag === "pre-app-start")).toEqual([]);
  });

  test("mixed planned engines fail before provider apply", async () => {
    const applied: AppPlan[] = [];
    const [appEntry, extraEntry] = acceleratedPlan.fileSync;
    if (appEntry === undefined || extraEntry === undefined) {
      throw new Error("Accelerated fixture has incomplete file-sync sessions");
    }
    const mixedPlan: AppPlan = makeAppPlanFixture({
      ...acceleratedPlan,
      fileSync: [appEntry, { ...extraEntry, engineId: "other" }],
      primaryService: acceleratedPlan.primaryService,
    });
    const harness = makeHarness({
      plannedApp: mixedPlan,
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
      onApply: (next) => applied.push(next),
    });
    await expect(runStart(harness, mixedPlan)).rejects.toBeInstanceOf(FileSyncStartError);
    expect(applied).toEqual([]);
    expect(harness.events).toEqual([]);
  });

  test("global Traefik dynamic config remains a host bind when sync is available", async () => {
    const traefik = ServiceName.make("traefik");
    const globalPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("global"),
      name: "global",
      slug: "global",
      services: {
        [traefik]: makeServicePlanFixture({
          ...web,
          name: traefik,
          mounts: [
            {
              type: "bind",
              source: "/host/lando/global/proxy-traefik/dynamic",
              target: PortablePath.make("/etc/traefik/dynamic"),
              readOnly: false,
              realization: "passthrough",
            },
          ],
        }),
      },
      primaryService: plan.primaryService,
    });
    const realized = await Effect.runPromise(
      resolveFileSyncMountPlan(globalPlan).pipe(
        provideFileSyncEngine({ ...TestFileSyncEngine, isAvailable: Effect.succeed(true) }),
      ),
    );
    expect(realized.fileSync).toEqual([]);
    const service = realized.services[traefik];
    if (service === undefined) throw new Error("Global Traefik was not planned");
    const bind = service.mounts[0];
    expect(bind?.type).toBe("bind");
    if (bind?.type === "bind") expect(bind.realization).toBe("passthrough");
    expect(Result.getOrThrow(containerHostConfigFragment(realized, service)).Binds).toContain(
      "/host/lando/global/proxy-traefik/dynamic:/etc/traefik/dynamic",
    );
  });

  test("invalid session coverage fails before acquiring an available adapter", async () => {
    const [appEntry, extraEntry] = acceleratedPlan.fileSync;
    if (appEntry === undefined || extraEntry === undefined) {
      throw new Error("Accelerated fixture has incomplete file-sync sessions");
    }
    const cases: ReadonlyArray<{ name: string; fileSync: AppPlan["fileSync"] }> = [
      { name: "empty", fileSync: [] },
      { name: "missing mount-0", fileSync: [appEntry] },
      { name: "duplicate app-mount", fileSync: [appEntry, appEntry] },
      {
        name: "orphan mount key",
        fileSync: [appEntry, { ...extraEntry, session: { ...extraEntry.session, mountKey: "mount-99" } }],
      },
      {
        name: "global app identity",
        fileSync: [
          appEntry,
          {
            ...extraEntry,
            session: {
              ...extraEntry.session,
              app: { kind: "global", id: plan.id, root: plan.root },
            },
          },
        ],
      },
      {
        name: "permission override",
        fileSync: [
          appEntry,
          {
            ...extraEntry,
            session: { ...extraEntry.session, permissions: { mode: "0644" } },
          },
        ],
      },
      {
        name: "wrong source",
        fileSync: [
          appEntry,
          { ...extraEntry, session: { ...extraEntry.session, source: AbsolutePath.make("/host/wrong") } },
        ],
      },
      {
        name: "wrong mode",
        fileSync: [appEntry, { ...extraEntry, session: { ...extraEntry.session, mode: "one-way-safe" } }],
      },
      {
        name: "wrong excludes",
        fileSync: [appEntry, { ...extraEntry, session: { ...extraEntry.session, excludes: ["vendor"] } }],
      },
      {
        name: "wrong volume",
        fileSync: [
          appEntry,
          {
            ...extraEntry,
            session: {
              ...extraEntry.session,
              target: { _tag: "volume", name: "wrong-volume", path: PortablePath.make("/extra") },
            },
          },
        ],
      },
      {
        name: "wrong target path",
        fileSync: [
          appEntry,
          {
            ...extraEntry,
            session: {
              ...extraEntry.session,
              target: {
                _tag: "volume",
                name: "test-start-web-mount-0",
                path: PortablePath.make("/wrong"),
              },
            },
          },
        ],
      },
    ];
    for (const { name, fileSync } of cases) {
      const resolved = await Effect.runPromise(
        Effect.result(
          resolveFileSyncMountPlan({ ...acceleratedPlan, fileSync }).pipe(
            provideFileSyncEngine({
              ...TestFileSyncEngine,
              id: "mutagen",
              isAvailable: Effect.succeed(true),
            }),
          ),
        ),
      );
      expect(resolved._tag, name).toBe("Failure");
      if (resolved._tag === "Failure") expect(resolved.failure).toBeInstanceOf(FileSyncStartError);
    }
  });

  test("a plan without accelerated mounts rejects orphan file-sync sessions", async () => {
    const resolved = await Effect.runPromise(
      Effect.result(resolveFileSyncMountPlan({ ...plan, fileSync: acceleratedPlan.fileSync })),
    );
    expect(resolved._tag).toBe("Failure");
  });

  test("an app bind alone needs only the app-mount session for complete coverage", async () => {
    const appEntry = acceleratedPlan.fileSync[0];
    if (appEntry === undefined) throw new Error("Accelerated fixture has no app-mount session");
    const appOnly: ServicePlan = makeServicePlanFixture({
      ...web,
      mounts: [
        {
          type: "bind",
          role: "app",
          source: plan.root,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          excludes: ["node_modules", "vendor"],
          includes: ["vendor"],
          mountKey: "app-mount",
        },
      ],
    });
    const appOnlyPlan: AppPlan = makeAppPlanFixture({
      ...acceleratedPlan,
      services: { [web.name]: appOnly },
      fileSync: [appEntry],
      primaryService: acceleratedPlan.primaryService,
    });
    const resolved = await Effect.runPromise(
      resolveFileSyncMountPlan(appOnlyPlan).pipe(
        provideFileSyncEngine({
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
        }),
      ),
    );
    expect(resolved).toBe(appOnlyPlan);
  });

  test("available injected adapter retains accelerated publication and sync sessions", async () => {
    const resolved = await Effect.runPromise(
      resolveFileSyncMountPlan(acceleratedPlan).pipe(
        provideFileSyncEngine({
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
        }),
      ),
    );
    expect(resolved).toBe(acceleratedPlan);
    expect(resolved.fileSync).toHaveLength(2);
    const service = resolved.services[web.name];
    if (service === undefined) throw new TypeError("Missing resolved web service");
    expect(serviceAppMount(service)?.realization).toBe("accelerated");
    expect(
      resolved.services[web.name]?.mounts
        .filter((m) => m.type === "bind")
        .every((m) => m.realization === "accelerated"),
    ).toBe(true);
  });
});

describe("file-sync start engine identity", () => {
  const events = { publish: () => Effect.void };

  test("nonempty session plan fails with a tagged error when no engine is selected", async () => {
    const result = await Effect.runPromise(Effect.result(startFileSyncSessions(acceleratedPlan, events)));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("Expected file-sync start to fail");
    expect(result.failure).toBeInstanceOf(FileSyncStartError);
    expect(result.failure).toMatchObject({
      engineId: "mutagen",
      message: expect.any(String),
      remediation: expect.stringContaining("ordinary bind mounts"),
    });
  });

  test("nonempty session plan rejects a different engine before invoking it", async () => {
    const wrongEngine = {
      ...TestFileSyncEngine,
      id: "other",
      isAvailable: Effect.die("wrong engine must not be probed"),
      listSessions: () => Effect.die("wrong engine must not list sessions"),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(acceleratedPlan, events).pipe(provideFileSyncEngine(wrongEngine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("Expected file-sync start to fail");
    expect(result.failure).toBeInstanceOf(FileSyncStartError);
    expect(result.failure).toMatchObject({
      engineId: "mutagen",
      message: expect.any(String),
      remediation: expect.any(String),
    });
  });
});

describe("file-sync session reconciliation", () => {
  const events = { publish: () => Effect.void };
  const entry = acceleratedPlan.fileSync[0];
  if (entry === undefined) throw new Error("Missing planned file-sync session");
  const singleSessionPlan: AppPlan = makeAppPlanFixture({
    ...acceleratedPlan,
    fileSync: [entry],
    services: {
      [web.name]: makeServicePlanFixture({
        ...acceleratedService,
        mounts: acceleratedService.mounts.filter((mount) => mount.target === "/app"),
      }),
    },
    primaryService: acceleratedPlan.primaryService,
  });
  const ref = FileSyncSessionRef.make("prior-app-mount");
  const listed = (
    spec = entry.session,
    status: FileSyncSessionInfo["status"] = "running",
  ): FileSyncSessionInfo => ({
    ref,
    app: spec.app,
    service: spec.service,
    mountKey: spec.mountKey,
    spec,
    status,
    lastUpdatedAt: DateTime.makeUnsafe("2026-05-28T00:00:00Z"),
  });

  test("rejects duplicate sessions without resuming, flushing, or terminating either", async () => {
    const calls: string[] = [];
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () =>
        Effect.succeed([listed(), { ...listed(), ref: FileSyncSessionRef.make("duplicate") }]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(FileSyncStartError);
      expect(result.failure.message).toContain("Multiple file-sync sessions");
      expect(result.failure.remediation).toContain("untouched");
    }
    expect(calls).toEqual([]);
  });

  test("resumes a legacy session whose root is realpath-equivalent to the plan", async () => {
    const legacyRoot = AbsolutePath.make(`${plan.root}-short`);
    await symlink(plan.root, legacyRoot);
    const calls: string[] = [];
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () =>
        Effect.succeed([
          listed({
            ...entry.session,
            app: { ...entry.session.app, root: legacyRoot },
            source: legacyRoot,
          }),
        ]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      createSession: () => Effect.sync(() => calls.push("create")).pipe(Effect.as(ref)),
    };
    try {
      await Effect.runPromise(
        startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine)),
      );
      expect(calls).toEqual(["flush"]);
    } finally {
      await rm(legacyRoot, { force: true });
    }
  });

  test("rejects full-spec drift without changing the existing session", async () => {
    const drifted = [
      { ...entry.session, source: AbsolutePath.make("/wrong") },
      { ...entry.session, mode: "one-way-safe" as const },
      { ...entry.session, excludes: ["vendor"] },
      { ...entry.session, permissions: { mode: "0644" } },
      {
        ...entry.session,
        target: { _tag: "volume" as const, name: "wrong", path: PortablePath.make("/app") },
      },
      { ...entry.session, app: { ...entry.session.app, kind: "global" as const } },
    ];
    for (const spec of drifted) {
      const calls: string[] = [];
      const engine = {
        ...TestFileSyncEngine,
        id: "mutagen",
        listSessions: () => Effect.succeed([listed(spec)]),
        resumeSession: () => Effect.sync(() => calls.push("resume")),
        flushSession: () => Effect.sync(() => calls.push("flush")),
        terminateSession: () => Effect.sync(() => calls.push("terminate")),
      };
      const result = await Effect.runPromise(
        Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("FileSyncDriftError");
        expect(result.failure.remediation).toContain("untouched");
      }
      expect(calls).toEqual([]);
    }
  });

  test("flushes a resumed paused session before reporting ready", async () => {
    const calls: string[] = [];
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () => Effect.succeed([listed({ ...entry.session }, "paused")]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      pauseSession: () => Effect.sync(() => calls.push("pause")),
    };
    await Effect.runPromise(
      startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine)),
    );
    expect(calls).toEqual(["resume", "flush"]);
  });

  test("retains a resumed session when blocking flush fails", async () => {
    const calls: string[] = [];
    const failure = new FileSyncStartError({
      engineId: "mutagen",
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () => Effect.succeed([listed(entry.session, "paused")]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.fail(failure),
      pauseSession: () => Effect.sync(() => calls.push("pause")),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBe(failure);
    expect(calls).toEqual(["resume"]);
  });

  test("leaves an errored existing session untouched", async () => {
    const calls: string[] = [];
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () =>
        Effect.succeed([
          {
            ...listed(entry.session, "errored"),
            detail: "Sync stopped itself. The volume may hold the only copy.",
          },
        ]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("FileSyncStartError");
      // The engine's own explanation is what tells the user which files to protect.
      expect(result.failure).toMatchObject({
        remediation: "Sync stopped itself. The volume may hold the only copy.",
      });
    }
    expect(calls).toEqual([]);
  });

  test("reports existing conflicted sessions as drift without changing them", async () => {
    const calls: string[] = [];
    const conflictedPaths = ["/app/sites/default/settings.php"];
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () => Effect.succeed([{ ...listed(entry.session, "errored"), conflictedPaths }]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(FileSyncDriftError);
      if (!(result.failure instanceof FileSyncDriftError)) throw new Error("Expected drift");
      expect(result.failure.sessionRef).toBe(ref);
      expect(result.failure.conflictedPaths).toEqual(conflictedPaths);
      expect(result.failure.remediation).toContain(String(ref));
    }
    expect(calls).toEqual([]);
  });
  test("retains a newly created session when blocking flush fails", async () => {
    const calls: string[] = [];
    const failure = new FileSyncStartError({
      engineId: "mutagen",
      message: "initial flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () => Effect.succeed([]),
      createSession: () =>
        Effect.sync(() => {
          calls.push("create");
          return ref;
        }),
      flushSession: () => Effect.sync(() => calls.push("flush")).pipe(Effect.andThen(Effect.fail(failure))),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const result = await Effect.runPromise(
      Effect.result(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBe(failure);
    expect(calls).toEqual(["create", "flush"]);
  });
  test("reports only the unmanaged flush failure without attempting termination", async () => {
    const startupFailure = new FileSyncStartError({
      engineId: "mutagen",
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const cleanupFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: ref,
      message: "terminate failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([]),
      createSession: () => Effect.succeed(ref),
      flushSession: () => Effect.fail(startupFailure),
      terminateSession: () => Effect.fail(cleanupFailure),
    };
    const exit = await Effect.runPromise(
      Effect.exit(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [startupFailure],
      );
    }
  });

  test("reports only the resumed-session flush failure without attempting pause", async () => {
    const startupFailure = new FileSyncStartError({
      engineId: "mutagen",
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const cleanupFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: ref,
      message: "pause failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([listed(entry.session, "paused")]),
      flushSession: () => Effect.fail(startupFailure),
      pauseSession: () => Effect.fail(cleanupFailure),
    };
    const exit = await Effect.runPromise(
      Effect.exit(startFileSyncSessions(singleSessionPlan, events).pipe(provideFileSyncEngine(engine))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [startupFailure],
      );
    }
  });

  test("keeps a reused persistent running session after its managed handle closes", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([listed()]),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    await Effect.runPromise(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(calls).toEqual(["flush"]);
  });

  test("keeps a newly created persistent session after its managed handle closes", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([]),
      createSession: () =>
        Effect.sync(() => {
          calls.push("create");
          return ref;
        }),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    await Effect.runPromise(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(calls).toEqual(["create", "flush"]);
  });

  test("keeps a reused persistent running session when a later flush fails", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const failure = new FileSyncStartError({
      engineId: "mutagen",
      message: "later flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const [first, second] = acceleratedPlan.fileSync;
    if (first === undefined || second === undefined) throw new Error("Missing planned sessions");
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: ({ mountKey }: { readonly mountKey?: string | undefined }) =>
        Effect.succeed(mountKey === first.session.mountKey ? [listed()] : []),
      createSession: () => Effect.succeed(FileSyncSessionRef.make("created")),
      flushSession: (session: FileSyncSessionRef) =>
        session === ref ? Effect.sync(() => calls.push("flush reused")) : Effect.fail(failure),
      terminateSession: (session: FileSyncSessionRef) =>
        Effect.sync(() => calls.push(`terminate ${session}`)),
    };
    const result = await Effect.runPromise(
      Effect.result(
        startFileSyncSessions(acceleratedPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
      ),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBe(failure);
    expect(calls).toEqual(["flush reused"]);
  });

  test("preserves the tagged startup failure without persistent cleanup errors", async () => {
    const scope = await Effect.runPromise(Scope.make());
    const startupFailure = new FileSyncStartError({
      engineId: "mutagen",
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const cleanupFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: ref,
      message: "terminate failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([]),
      createSession: () => Effect.succeed(ref),
      flushSession: () => Effect.fail(startupFailure),
      terminateSession: () => Effect.fail(cleanupFailure),
    };
    const exit = await Effect.runPromise(
      Effect.exit(
        startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [startupFailure],
      );
    }
  });

  test("retains a new persistent session if startup is interrupted during flush", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    let reachedFlush: () => void = () => undefined;
    const flushing = new Promise<void>((resolve) => {
      reachedFlush = resolve;
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([]),
      createSession: () =>
        Effect.sync(() => {
          calls.push("create");
          return ref;
        }),
      flushSession: () =>
        Effect.sync(() => {
          calls.push("flush");
          reachedFlush();
        }).pipe(Effect.andThen(Effect.never)),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const fiber = Effect.runFork(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await flushing;
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual(["create", "flush"]);
  });

  test("tracks a new persistent session before honoring an acquisition-time interrupt", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    let enteredCreate: () => void = () => undefined;
    const creating = new Promise<void>((resolve) => {
      enteredCreate = resolve;
    });
    let finishCreate: () => void = () => undefined;
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([]),
      createSession: () =>
        Effect.callback<FileSyncSessionRef, FileSyncStartError>((resume) => {
          calls.push("create");
          finishCreate = () => resume(Effect.succeed(ref));
          enteredCreate();
        }),
      flushSession: () => Effect.never,
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const fiber = Effect.runFork(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await creating;
    const interrupting = Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    finishCreate();
    const exit = await interrupting;
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual(["create"]);
  });

  test("retains a reused ephemeral session until its owner closes after interrupted flush", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    let reachedFlush: () => void = () => undefined;
    const flushing = new Promise<void>((resolve) => {
      reachedFlush = resolve;
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: false,
      listSessions: () => Effect.succeed([listed()]),
      flushSession: () =>
        Effect.sync(() => {
          calls.push("flush");
          reachedFlush();
        }).pipe(Effect.andThen(Effect.never)),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const fiber = Effect.runFork(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await flushing;
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual(["flush"]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(calls).toEqual(["flush", "terminate"]);
  });

  test("managed scope close reports all ephemeral pause and terminate failures", async () => {
    const scope = await Effect.runPromise(Scope.make());
    const calls: string[] = [];
    const second = acceleratedPlan.fileSync[1];
    if (second === undefined) throw new Error("Missing second planned session");
    const otherRef = FileSyncSessionRef.make("prior-extra-mount");
    const pauseFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: ref,
      message: "pause failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const terminateFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: otherRef,
      message: "terminate failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: false,
      listSessions: ({ mountKey }: { readonly mountKey?: string | undefined }) =>
        Effect.succeed(
          mountKey === entry.session.mountKey
            ? [listed(entry.session, "paused")]
            : [{ ...listed(second.session), ref: otherRef }],
        ),
      resumeSession: () => Effect.void,
      flushSession: () => Effect.void,
      pauseSession: () =>
        Effect.sync(() => {
          calls.push("pause");
        }).pipe(Effect.andThen(Effect.fail(pauseFailure))),
      terminateSession: () =>
        Effect.sync(() => {
          calls.push("terminate");
        }).pipe(Effect.andThen(Effect.fail(terminateFailure))),
    };
    await Effect.runPromise(
      startFileSyncSessions(acceleratedPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    const exit = await Effect.runPromise(Effect.exit(Scope.close(scope, Exit.void)));
    expect(calls.sort()).toEqual(["pause", "terminate"]);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const defects = Array.from(exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect));
      expect(defects).toHaveLength(2);
      expect(defects).toContain(pauseFailure);
      expect(defects).toContain(terminateFailure);
    }
  });

  test("terminates a reused ephemeral running session when its managed handle closes", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: false,
      listSessions: () => Effect.succeed([listed()]),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    await Effect.runPromise(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(calls).toEqual(["flush", "terminate"]);
  });

  test("keeps a resumed persistent session running after managed handle close", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: () => Effect.succeed([listed(entry.session, "paused")]),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      pauseSession: () => Effect.sync(() => calls.push("pause")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    await Effect.runPromise(
      startFileSyncSessions(singleSessionPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(calls).toEqual(["resume", "flush"]);
  });

  test("retains a reused persistent session when a later startup step fails", async () => {
    const calls: string[] = [];
    const scope = await Effect.runPromise(Scope.make());
    const failure = new FileSyncStartError({
      engineId: "mutagen",
      message: "create failed",
      remediation: "Fix the reported file-sync session failure, then retry `lando start`.",
    });
    const [first, second] = acceleratedPlan.fileSync;
    if (first === undefined || second === undefined) throw new Error("Missing planned sessions");
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      sessionsPersistAcrossProcesses: true,
      listSessions: ({ mountKey }: { readonly mountKey?: string | undefined }) =>
        Effect.succeed(mountKey === first.session.mountKey ? [listed(entry.session, "paused")] : []),
      resumeSession: () => Effect.sync(() => calls.push("resume")),
      flushSession: () => Effect.sync(() => calls.push("flush")),
      createSession: () => Effect.fail(failure),
      pauseSession: () => Effect.sync(() => calls.push("pause")),
      terminateSession: () => Effect.sync(() => calls.push("terminate")),
    };
    const result = await Effect.runPromise(
      Effect.result(
        startFileSyncSessions(acceleratedPlan, events, { scope }).pipe(provideFileSyncEngine(engine)),
      ),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBe(failure);
    expect(calls).toEqual(["resume", "flush"]);
  });

  test("uses distinct progress IDs for the same mount key in two services", async () => {
    const secondService = ServiceName.make("database");
    const otherEntry = {
      ...entry,
      session: {
        ...entry.session,
        service: secondService,
        target: {
          _tag: "volume" as const,
          name: "test-start-database-app-mount",
          path: PortablePath.make("/app"),
        },
      },
    };
    const singleService = singleSessionPlan.services[web.name];
    if (singleService === undefined) throw new Error("Missing single service fixture");
    const twoServicePlan: AppPlan = makeAppPlanFixture({
      ...singleSessionPlan,
      fileSync: [entry, otherEntry],
      services: {
        ...singleSessionPlan.services,
        [secondService]: makeServicePlanFixture({ ...singleService, name: secondService }),
      },
      primaryService: singleSessionPlan.primaryService,
    });
    const published: Array<Parameters<ProgressEmitter["publish"]>[0]> = [];
    const collectingEvents = {
      publish: (event: Parameters<ProgressEmitter["publish"]>[0]) =>
        Effect.sync(() => {
          published.push(event);
        }),
    };
    const engine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      listSessions: () => Effect.succeed([]),
      createSession: (spec: typeof entry.session) =>
        Effect.succeed(FileSyncSessionRef.make(`${spec.service}-${spec.mountKey}`)),
    };
    await Effect.runPromise(
      startFileSyncSessions(twoServicePlan, collectingEvents).pipe(provideFileSyncEngine(engine)),
    );
    const tree = published.find((event) => event._tag === "task.tree.start");
    const started = published.filter((event) => event._tag === "task.start").map((event) => event.taskId);
    const completed = published
      .filter((event) => event._tag === "task.complete")
      .map((event) => event.taskId);
    expect(tree?._tag).toBe("task.tree.start");
    if (tree?._tag === "task.tree.start") {
      expect(tree.children).toEqual([
        { id: "start-file-sync-test-start:web/app-mount", label: "Sync web/app-mount" },
        { id: "start-file-sync-test-start:database/app-mount", label: "Sync database/app-mount" },
      ]);
    }
    expect(started).toEqual([
      "start-file-sync-test-start:web/app-mount",
      "start-file-sync-test-start:database/app-mount",
    ]);
    expect(completed).toEqual(started);
  });
});

describe("prior accelerated mount guard", () => {
  test("blocks unavailable adapter fallback when the provider previously accelerated the app", async () => {
    let applied = false;
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      appliedFileSyncState: "accelerated",
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(false) },
      onApply: () => {
        applied = true;
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow("saved accelerated app requires");
    expect(applied).toBe(false);
  });

  test("blocks an ordinary current plan when prior accelerated state remains", async () => {
    let applied = false;
    const harness = makeHarness({
      plannedApp: plan,
      appliedFileSyncState: "accelerated",
      onApply: () => {
        applied = true;
      },
    });
    await expect(runStart(harness, plan)).rejects.toThrow("saved accelerated app requires");
    expect(applied).toBe(false);
  });

  test("rejects a preparing provider that cannot inspect prior accelerated state", async () => {
    let applied = false;
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      providerCanInspectFileSync: false,
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
      onApply: () => {
        applied = true;
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow(
      "cannot verify previous accelerated mount state",
    );
    expect(applied).toBe(false);
  });

  test("blocks provider fallback from available sync when prior mounts were accelerated", async () => {
    let applied = false;
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      providerCanPrepareFileSync: false,
      appliedFileSyncState: "accelerated",
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
      onApply: () => {
        applied = true;
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toBeInstanceOf(FileSyncStartError);
    expect(applied).toBe(false);
  });
  test("blocks uncertain prior state and refuses unavailable acceleration even for a fresh app", async () => {
    const unknown = makeHarness({
      plannedApp: acceleratedPlan,
      appliedFileSyncState: "unknown",
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(false) },
    });
    await expect(runStart(unknown, acceleratedPlan)).rejects.toThrow("could not be verified");
    const applied: AppPlan[] = [];
    const fresh = makeHarness({
      plannedApp: acceleratedPlan,
      appliedFileSyncState: "missing",
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(false) },
      onApply: (next) => applied.push(next),
    });
    await expect(runStart(fresh, acceleratedPlan)).rejects.toBeInstanceOf(FileSyncStartError);
    expect(applied).toEqual([]);
  });
});
describe("pre-apply accelerated mount preparation", () => {
  test("refuses accelerated mounts when the selected provider has no target preparation hook", async () => {
    const applied: AppPlan[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      providerCanPrepareFileSync: false,
      onApply: (next) => applied.push(next),
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toBeInstanceOf(FileSyncStartError);
    expect(applied).toEqual([]);
    await Effect.runPromise(
      readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
        Effect.provide(harness.stateStore.layer),
      ),
    );
  });
  test("ordinary mounts start without a target preparation hook or pending journal", async () => {
    const harness = makeHarness({ plannedApp: plan, providerCanPrepareFileSync: false });
    await runStart(harness, plan);
    await Effect.runPromise(
      readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
        Effect.provide(harness.stateStore.layer),
      ),
    );
  });
  test("rejects missing, extra, duplicate, or altered prepared targets before creating sessions", async () => {
    const planned = acceleratedPlan.fileSync;
    const good = planned.map(({ session }, index) => ({
      session,
      endpoint: {
        _tag: "container" as const,
        containerId: ["helper", index].join("-"),
        path: AbsoluteContainerPath.make("/sync"),
        volumeName: session.target._tag === "volume" ? session.target.name : "",
      },
    }));
    const first = good[0];
    const second = good[1];
    if (first === undefined || second === undefined) throw new Error("Expected two prepared targets.");
    const cases = [
      { name: "missing", targets: [first] },
      {
        name: "extra",
        targets: [...good, { ...first, endpoint: { ...first.endpoint, containerId: "extra" } }],
      },
      { name: "duplicate session", targets: [first, { ...first, endpoint: second.endpoint }] },
      { name: "duplicate endpoint", targets: [first, { ...second, endpoint: first.endpoint }] },
      {
        name: "changed source",
        targets: [first, { ...second, session: { ...second.session, source: AbsolutePath.make("/other") } }],
      },
      {
        name: "changed volume",
        targets: [first, { ...second, endpoint: { ...second.endpoint, volumeName: "other-volume" } }],
      },
    ] as const;
    for (const item of cases) {
      const actions: string[] = [];
      const harness = makeHarness({
        plannedApp: acceleratedPlan,
        preparedFileSyncTargets: () => item.targets,
        onApply: () => actions.push("apply"),
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
          listSessions: () => Effect.succeed([]),
          createSession: () =>
            Effect.sync(() => {
              actions.push("create");
              return FileSyncSessionRef.make("unexpected");
            }),
        },
      });
      await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
      expect(actions).toEqual([]);
      await Effect.runPromise(
        readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
          Effect.provide(harness.stateStore.layer),
        ),
      );
    }
  });

  test("retains the journal with remediation when prepared targets have no rollback", async () => {
    const actions: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      preparedFileSyncTargets: () => [],
      onApply: () => actions.push("apply"),
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      await expectRetainedStart(harness, exit.cause);
      expect(
        Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))[0],
      ).toMatchObject({
        _tag: "FileSyncStartError",
        message: expect.stringContaining("target"),
      });
    }
    expect(actions).toEqual([]);
    const pending = await Effect.runPromiseExit(
      readPendingAcceleratedStart(app).pipe(Effect.provide(harness.stateStore.layer)),
    );
    expect(pending).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
  });

  test("binds only the validated app target set before creating sessions", async () => {
    const actions: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => actions.push("prepare"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        createSession: () => Effect.die(new Error("The shared engine must not create an app session.")),
        bindPreparedTargets: (selectedPlan, targets) =>
          Effect.sync(() => {
            expect(actions).toEqual(["prepare"]);
            actions.push("bind");
            expect(selectedPlan.fileSync.map((entry) => entry.session)).toEqual(
              targets.map((target) => target.session),
            );
            return {
              boundApp: { kind: "user" as const, id: selectedPlan.id, root: selectedPlan.root },
              ...TestFileSyncEngine,
              id: "mutagen",
              isAvailable: Effect.succeed(true),
              listSessions: () => Effect.succeed([]),
              createSession: (spec) =>
                Effect.sync(() => {
                  expect(targets.some((target) => target.session === spec)).toBe(true);
                  actions.push("create");
                  return FileSyncSessionRef.make(`scoped-${spec.mountKey}`);
                }),
              flushSession: () => Effect.sync(() => actions.push("flush")),
            };
          }),
      },
      onApply: () => actions.push("apply"),
    });
    await runStart(harness, acceleratedPlan);
    expect(actions).toEqual(["prepare", "bind", "create", "flush", "create", "flush", "apply"]);
  });

  test.each([
    { field: "kind", app: { kind: "scratch" as const, id: plan.id, root: plan.root } },
    { field: "id", app: { kind: "user" as const, id: "another-app", root: plan.root } },
    { field: "root", app: { kind: "user" as const, id: plan.id, root: AbsolutePath.make("/another-app") } },
  ])("rejects a bound engine with the wrong app $field before session mutation", async ({ app }) => {
    for (const owned of [false, true]) {
      // Given a same-ID engine bound to a different app and a fresh shared inventory.
      const actions: string[] = [];
      const requestedApp = { kind: "user", id: plan.id, root: plan.root } as const;
      const harness = makeHarness({
        plannedApp: acceleratedPlan,
        onApply: () => actions.push("apply"),
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
          listSessions: (filter) =>
            Effect.sync(() => {
              expect(filter).toEqual({ app: requestedApp });
              actions.push("inventory");
              return owned
                ? acceleratedPlan.fileSync.map(({ session }) => ({
                    ref: FileSyncSessionRef.make(session.mountKey),
                    app: session.app,
                    service: session.service,
                    mountKey: session.mountKey,
                    spec: session,
                    status: "paused" as const,
                    lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
                  }))
                : [];
            }),
          bindPreparedTargets: () =>
            Effect.succeed({
              ...TestFileSyncEngine,
              id: "mutagen",
              boundApp: app,
              isAvailable: Effect.succeed(true),
              listSessions: () =>
                Effect.sync(() => {
                  actions.push("wrong-inventory");
                  return [];
                }),
              createSession: () =>
                Effect.sync(() => {
                  actions.push("create");
                  return FileSyncSessionRef.make("wrong-app");
                }),
            }),
        },
      });
      // When startup receives the wrong-app binding.
      const exit = await Effect.runPromiseExit(
        startApp({}, { plan: acceleratedPlan, root: plan.root, app: requestedApp }).pipe(
          Effect.provide(harness.layer),
        ),
      );
      // Then the rejected engine and prepared targets remain untouched.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(
          Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)),
        ).toContainEqual(expect.objectContaining({ _tag: "FileSyncStartError", engineId: "mutagen" }));
      }
      expect(actions).toEqual([]);
      const journal = await Effect.runPromiseExit(
        readPendingAcceleratedStart(requestedApp).pipe(Effect.provide(harness.stateStore.layer)),
      );
      expect(journal).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
    }
  });

  test("interruption during binding preserves targets and the pending journal", async () => {
    const actions: string[] = [];
    let bindingStarted = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      bindingStarted = resolve;
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => actions.push("prepare"),
      onApply: () => actions.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        createSession: () => Effect.die(new Error("Interrupted binding reached session creation.")),
        bindPreparedTargets: () =>
          Effect.sync(() => {
            actions.push("bind");
            bindingStarted();
          }).pipe(Effect.andThen(Effect.never)),
      },
    });
    const fiber = Effect.runFork(
      startApp(
        {},
        {
          plan: acceleratedPlan,
          root: acceleratedPlan.root,
          app: { kind: "user", id: acceleratedPlan.id, root: acceleratedPlan.root },
        },
      ).pipe(Effect.provide(harness.layer)),
    );
    await entered;
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(actions).toEqual(["prepare", "bind"]);
    await Effect.runPromise(
      readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
        Effect.provide(harness.stateStore.layer),
      ),
    );
  });

  test("interruption during bound-engine availability preserves targets regardless of inventory", async () => {
    for (const ledgerReadable of [true, false]) {
      const actions: string[] = [];
      let checkingAvailability = (): void => undefined;
      const entered = new Promise<void>((resolve) => {
        checkingAvailability = resolve;
      });
      const harness = makeHarness({
        plannedApp: acceleratedPlan,
        onPrepareFileSync: () => actions.push("prepare"),
        onApply: () => actions.push("apply"),
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
          createSession: () => Effect.die(new Error("Shared engine used after binding.")),
          bindPreparedTargets: () =>
            Effect.sync(() => {
              actions.push("bind");
              return {
                boundApp: { kind: "user" as const, id: plan.id, root: plan.root },
                ...TestFileSyncEngine,
                id: "mutagen",
                isAvailable: Effect.sync(() => {
                  actions.push("availability");
                  checkingAvailability();
                }).pipe(Effect.andThen(Effect.never)),
                listSessions: () =>
                  ledgerReadable
                    ? Effect.succeed([])
                    : Effect.fail(
                        new FileSyncStartError({
                          engineId: "mutagen",
                          message: "Durable session ownership could not be read.",
                          remediation: "Inspect the retained ownership ledger before retrying.",
                        }),
                      ),
                createSession: () => Effect.die(new Error("Availability interruption reached creation.")),
              };
            }),
        },
      });
      const fiber = Effect.runFork(
        startApp(
          {},
          {
            plan: acceleratedPlan,
            root: acceleratedPlan.root,
            app: { kind: "user", id: acceleratedPlan.id, root: acceleratedPlan.root },
          },
        ).pipe(Effect.provide(harness.layer)),
      );
      await entered;
      const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(actions).toEqual(["prepare", "bind", "availability"]);
      const journal = await Effect.runPromiseExit(
        readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
          Effect.provide(harness.stateStore.layer),
        ),
      );
      expect(journal).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
    }
  });

  test("interruption finishes when the ownership inventory stalls", async () => {
    const actions: string[] = [];
    let checkingAvailability = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      checkingAvailability = resolve;
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => actions.push("prepare"),
      onApply: () => actions.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        createSession: () => Effect.die(new Error("Interrupted availability reached creation.")),
        bindPreparedTargets: () =>
          Effect.succeed({
            boundApp: { kind: "user" as const, id: plan.id, root: plan.root },
            ...TestFileSyncEngine,
            id: "mutagen",
            isAvailable: Effect.sync(() => {
              actions.push("availability");
              checkingAvailability();
            }).pipe(Effect.andThen(Effect.never)),
            listSessions: () =>
              Effect.sync(() => actions.push("inventory")).pipe(Effect.andThen(Effect.never)),
          }),
      },
    });
    const fiber = Effect.runFork(
      startApp(
        {},
        {
          plan: acceleratedPlan,
          root: acceleratedPlan.root,
          app: { kind: "user", id: acceleratedPlan.id, root: acceleratedPlan.root },
        },
      ).pipe(Effect.provide(harness.layer)),
    );
    await entered;
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(actions).toEqual(["prepare", "availability"]);
    const journal = await Effect.runPromiseExit(
      readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
        Effect.provide(harness.stateStore.layer),
      ),
    );
    expect(journal).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
  }, 10_000);

  test("keeps simultaneous apps on separate bound engines", async () => {
    const otherRootPath = mkdtempSync(join(tmpdir(), "lando-other-start-"));
    const otherRoot = AbsolutePath.make(otherRootPath);
    const otherId = AppId.make("other-app");
    const otherAppMount = serviceAppMount(acceleratedService);
    if (otherAppMount === undefined) throw new Error("Accelerated test service needs an app mount.");
    const otherPlan: AppPlan = makeAppPlanFixture({
      ...acceleratedPlan,
      id: otherId,
      name: "other-app",
      slug: "other-app",
      root: otherRoot,
      identity: { appRoot: otherRoot, ownerKey: appIdentityKey("owner", otherRoot), dataName: "other-app" },
      services: {
        [web.name]: makeServicePlanFixture({
          ...acceleratedService,
          mounts: acceleratedService.mounts.map((mount) =>
            mount.type === "bind" && mount.role === "app" ? { ...mount, source: otherRoot } : mount,
          ),
        }),
      },
      fileSync: acceleratedPlan.fileSync.map((entry) => ({
        ...entry,
        session: {
          ...entry.session,
          app: { kind: "user" as const, id: otherId, root: otherRoot },
          source: entry.session.mountKey === "app-mount" ? otherRoot : entry.session.source,
          target:
            entry.session.target._tag === "volume"
              ? {
                  ...entry.session.target,
                  name: fileSyncVolumeName(
                    "other-app",
                    String(entry.session.service),
                    entry.session.mountKey,
                  ),
                }
              : entry.session.target,
        },
      })),
      primaryService: acceleratedPlan.primaryService,
    });
    const boundApps: string[] = [];
    const createdApps: string[] = [];
    const sharedEngine = {
      ...TestFileSyncEngine,
      id: "mutagen",
      isAvailable: Effect.succeed(true),
      createSession: () => Effect.die(new Error("Shared engine used for creation.")),
      bindPreparedTargets: (
        boundPlan: AppPlanBase,
        targets: ReadonlyArray<import("@lando/sdk/schema").PreparedFileSyncTarget>,
      ) =>
        Effect.sync(() => {
          boundApps.push(String(boundPlan.id));
          return {
            boundApp: { kind: "user" as const, id: boundPlan.id, root: boundPlan.root },
            ...TestFileSyncEngine,
            id: "mutagen",
            isAvailable: Effect.succeed(true),
            listSessions: () => Effect.succeed([]),
            createSession: (spec: import("@lando/sdk/schema").FileSyncSessionSpec) =>
              Effect.sync(() => {
                expect(spec.app.id).toBe(boundPlan.id);
                expect(targets.some((target) => target.session === spec)).toBe(true);
                createdApps.push(String(spec.app.id));
                return FileSyncSessionRef.make(`${boundPlan.id}-${spec.mountKey}`);
              }),
          };
        }),
    };
    try {
      await Promise.all([
        runStart(makeHarness({ plannedApp: acceleratedPlan, fileSync: sharedEngine }), acceleratedPlan),
        runStart(makeHarness({ plannedApp: otherPlan, fileSync: sharedEngine }), otherPlan),
      ]);
      expect(boundApps.sort()).toEqual([String(acceleratedPlan.id), String(otherId)].sort());
      expect(createdApps.filter((id) => id === String(acceleratedPlan.id))).toHaveLength(2);
      expect(createdApps.filter((id) => id === String(otherId))).toHaveLength(2);
    } finally {
      rmSync(otherRootPath, { recursive: true, force: true });
    }
  });

  test.each([
    { inventory: "existing", interrupted: false },
    { inventory: "error", interrupted: false },
    { inventory: "timeout", interrupted: false },
    { inventory: "empty", interrupted: false },
    { inventory: "existing", interrupted: true },
    { inventory: "error", interrupted: true },
    { inventory: "timeout", interrupted: true },
    { inventory: "empty", interrupted: true },
  ] as const)(
    "preserves $inventory ownership when app binding fails (interrupted=$interrupted)",
    async ({ inventory, interrupted }) => {
      // Given prepared targets that may already have persistent session owners.
      const actions: string[] = [];
      const app = { kind: "user", id: plan.id, root: plan.root } as const;
      const sessions: ReadonlyArray<FileSyncSessionInfo> = acceleratedPlan.fileSync.map((entry) => ({
        ref: FileSyncSessionRef.make(`existing-${entry.session.mountKey}`),
        app: entry.session.app,
        service: entry.session.service,
        mountKey: entry.session.mountKey,
        spec: entry.session,
        status: "paused",
        lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
      }));
      const bindingError = new FileSyncStartError({
        engineId: "mutagen",
        message: "Could not bind verified endpoints.",
        remediation: "Retry after checking the provider endpoints.",
      });
      const inventoryError = new FileSyncStartError({
        engineId: "mutagen",
        message: "Durable inventory is unreadable.",
        remediation: "Repair the session ledger before retrying.",
      });
      const harness = makeHarness({
        plannedApp: acceleratedPlan,
        onPrepareFileSync: () => actions.push("prepare"),
        onApply: () => actions.push("apply"),
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(true),
          sessionsPersistAcrossProcesses: true,
          listSessions: Effect.fnUntraced(function* (filter) {
            expect(filter).toEqual({ app });
            actions.push("inventory");
            switch (inventory) {
              case "existing":
                return sessions;
              case "error":
                return yield* Effect.fail(inventoryError);
              case "timeout":
                return yield* Effect.never;
              case "empty":
                return [];
            }
          }),
          createSession: () => Effect.die(new Error("Binding failure reached the shared engine.")),
          bindPreparedTargets: () =>
            Effect.sync(() => actions.push("bind")).pipe(
              Effect.andThen(interrupted ? Effect.interrupt : Effect.fail(bindingError)),
            ),
        },
      });
      // When binding fails or is interrupted before session reconciliation.
      const exit = await Effect.runPromiseExit(
        startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
      );
      // Then no inventory probe or target rollback runs after binding failure.
      expect(actions).toEqual(["prepare", "bind"]);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        if (interrupted) expect(Cause.hasInterrupts(exit.cause)).toBe(true);
        else
          expect(
            Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)),
          ).toContain(bindingError);
      }
      const journal = await Effect.runPromiseExit(
        readPendingAcceleratedStart(app).pipe(Effect.provide(harness.stateStore.layer)),
      );
      expect(journal).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
    },
  );

  test("retains a fresh durable start when the session ledger is unavailable, then retries", async () => {
    const actions: string[] = [];
    const attemptsAtApply: Array<string | undefined> = [];
    const app = { kind: "user", id: acceleratedPlan.id, root: acceleratedPlan.root } as const;
    let ledgerAvailable = false;
    const unavailable = new FileSyncStartError({
      engineId: "mutagen",
      message: "The session ledger is locked by another app.",
      remediation: "Retry start once the other sync operation finishes.",
    });
    const lifecycle = {
      invalidateDrain: () => Effect.sync(() => actions.push("invalidate")),
      drain: () => Effect.sync(() => actions.push("drain")),
      dispose: () => Effect.void,
      completeDisposal: () => Effect.void,
      disposalPhase: () => Effect.succeed("active" as const),
    };
    const bound = {
      ...TestFileSyncEngine,
      id: "mutagen",
      boundApp: app,
      sessionsPersistAcrossProcesses: true,
      isAvailable: Effect.succeed(true),
      appLifecycle: lifecycle,
      listSessions: () =>
        Effect.sync(() => {
          actions.push("inventory");
        }).pipe(Effect.andThen(ledgerAvailable ? Effect.succeed([]) : Effect.fail(unavailable))),
      createSession: (spec: (typeof acceleratedPlan.fileSync)[number]["session"]) =>
        Effect.sync(() => {
          actions.push(`create:${spec.mountKey}`);
          return FileSyncSessionRef.make(`sync-${spec.mountKey}`);
        }),
      flushSession: (ref: FileSyncSessionRef) =>
        Effect.sync(() => {
          actions.push(`flush:${ref}`);
        }),
    };
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => actions.push("prepare"),
      onApply: () =>
        readJournal(app).pipe(
          Effect.tap(({ pending }) =>
            Effect.sync(() => {
              attemptsAtApply.push(pending?.attemptId);
              actions.push("apply");
            }),
          ),
          Effect.orDie,
          Effect.provide(harness.stateStore.layer),
        ),
      fileSync: {
        ...bound,
        bindPreparedTargets: () =>
          Effect.sync(() => {
            actions.push("bind");
            return bound;
          }),
      },
    });
    const target = { plan: acceleratedPlan, root: acceleratedPlan.root, app };
    const first = await Effect.runPromiseExit(startApp({}, target).pipe(Effect.provide(harness.layer)));
    expect(Exit.isFailure(first)).toBe(true);
    expect(actions.slice(0, 2)).toEqual(["prepare", "bind"]);
    expect(actions.filter((action) => action === "inventory")).toHaveLength(1);
    expect(actions).not.toContain("apply");
    expect(actions.some((action) => action.startsWith("create:"))).toBe(false);
    const failedJournal = await Effect.runPromise(
      readJournal(app).pipe(Effect.provide(harness.stateStore.layer)),
    );
    expect(failedJournal.pending?.phase).toBe("preparing");

    ledgerAvailable = true;
    await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));
    expect(actions).toContain("invalidate");
    expect(actions).toContain("apply");
    expect(actions.filter((action) => action.startsWith("create:"))).toHaveLength(2);
    const completedJournal = await Effect.runPromise(
      readJournal(app).pipe(Effect.provide(harness.stateStore.layer)),
    );
    expect(attemptsAtApply).toEqual([failedJournal.pending?.attemptId]);
    expect(completedJournal.pending).toBeNull();
  });

  test("retains the preparing journal after rejected targets without a rollback path", async () => {
    const actions: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      preparedFileSyncTargets: () => [],
      fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
      onApply: () => actions.push("apply"),
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(actions).toEqual([]);
    const pending = await Effect.runPromiseExit(
      readPendingAcceleratedStart({ kind: "user", id: plan.id, root: plan.root }).pipe(
        Effect.provide(harness.stateStore.layer),
      ),
    );
    expect(pending).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
  });

  test("does not invalidate a drain for an ordinary first start", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        appLifecycle: {
          invalidateDrain: () =>
            Effect.sync(() => {
              order.push("invalidate");
            }),
          drain: () => Effect.void,
          dispose: () => Effect.void,
          completeDisposal: () => Effect.void,
          disposalPhase: () => Effect.succeed("active" as const),
        },
      },
    });
    await runStart(harness, acceleratedPlan);
    expect(order).toEqual(["prepare", "apply"]);
  });

  test("invalidates a saved durable drain before init hooks run", async () => {
    const order: string[] = [];
    const sessions: ReadonlyArray<FileSyncSessionInfo> = acceleratedPlan.fileSync.map((entry) => ({
      ref: FileSyncSessionRef.make(`sync-${entry.session.mountKey}`),
      app: entry.session.app,
      service: entry.session.service,
      mountKey: entry.session.mountKey,
      spec: entry.session,
      status: "paused",
      lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
    }));
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      appliedFileSyncState: "accelerated",
      onPublish: (event) =>
        event._tag === "pre-init"
          ? Effect.sync(() => {
              order.push("init");
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new EventError({
                    message: "stop after init",
                    event: "pre-init",
                    remediation:
                      "Fix the handler or emitter for event `pre-init`, then re-run the operation that publishes it.",
                  }),
                ),
              ),
            )
          : Effect.void,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed(sessions),
        appLifecycle: {
          invalidateDrain: () =>
            Effect.sync(() => {
              order.push("invalidate");
            }),
          drain: () => Effect.void,
          dispose: () => Effect.void,
          completeDisposal: () => Effect.void,
          disposalPhase: () => Effect.succeed("active" as const),
        },
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow("stop after init");
    expect(order).toEqual(["invalidate", "init"]);
  });

  test("flushes every session before app containers start and builds after apply", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      onBuildApp: () => order.push("buildApp"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) =>
          Effect.sync(() => {
            order.push(`create:${spec.mountKey}`);
            return FileSyncSessionRef.make(`sync-${spec.mountKey}`);
          }),
        flushSession: (ref) =>
          Effect.sync(() => {
            order.push(`flush:${ref}`);
          }),
      },
    });
    await runStart(harness, acceleratedPlan);
    expect(order).toEqual([
      "prepare",
      "create:app-mount",
      "flush:sync-app-mount",
      "create:mount-0",
      "flush:sync-mount-0",
      "apply",
      "buildApp",
    ]);
  });

  test("apply failure after flush leaves prepared targets untouched", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      applyEffect: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "apply",
          message: "app container failed to start",
          remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
        }),
      ),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: (ref) =>
          Effect.sync(() => {
            order.push(`flush:${ref}`);
          }),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual(["prepare", "flush:sync-app-mount", "flush:sync-mount-0", "apply"]);
  });
  test("provider apply failure retains writers, persistent sessions, and targets", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      onDestroy: () => order.push("destroy"),
      applyEffect: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "apply",
          message: "failed",
          remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
        }),
      ),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) =>
          Effect.sync(() => {
            order.push(`create:${spec.mountKey}`);
            return FileSyncSessionRef.make(`sync-${spec.mountKey}`);
          }),
        flushSession: (ref) => Effect.sync(() => order.push(`flush:${ref}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual([
      "prepare",
      "create:app-mount",
      "flush:sync-app-mount",
      "create:mount-0",
      "flush:sync-mount-0",
      "apply",
    ]);
  });

  test("provider apply failure preserves its cause when target rollback is unavailable", async () => {
    const order: string[] = [];
    const applyFailure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "apply",
      message: "app container failed to start",
      remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onApply: () => order.push("apply"),
      onDestroy: () => order.push("destroy"),
      applyEffect: Effect.fail(applyFailure),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failures = Array.from(
        exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
      );
      expect(failures).toContain(applyFailure);
      await expectRetainedStart(harness, exit.cause);
    }
    expect(order).toEqual(["apply"]);
    const pending = await Effect.runPromiseExit(
      readPendingAcceleratedStart(app).pipe(Effect.provide(harness.stateStore.layer)),
    );
    expect(pending).toMatchObject({ _tag: "Success", value: { phase: "apply-intent" } });
  });

  test("apply failure retains the journal without attempting fallible session cleanup", async () => {
    const applyFailure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "apply",
      message: "app container failed to start",
      remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
    });
    const terminateFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: "sync-mount-0",
      message: "session termination failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      applyEffect: Effect.fail(applyFailure),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: () => Effect.fail(terminateFailure),
      },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [applyFailure],
      );
      await expectRetainedStart(harness, exit.cause);
    }
  });

  test("a post-apply start event failure retains writers and persistent sessions", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onDestroy: () => order.push("destroy"),
      onPublish: (event) =>
        event._tag === "post-app-start"
          ? Effect.fail(
              new EventError({
                message: "post-app-start failed",
                event: "post-app-start",
                remediation:
                  "Fix the handler or emitter for event `post-app-start`, then re-run the operation that publishes it.",
              }),
            )
          : Effect.void,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow("post-app-start failed");
    expect(order).toEqual([]);
  });

  test("a later post-start publish failure retains routes and persistent sessions", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: routedAcceleratedPlan,
      onRemoveRoutes: () => order.push("remove-routes"),
      onDestroy: () => order.push("destroy"),
      onPublish: (event) =>
        event._tag === "post-start"
          ? Effect.fail(
              new EventError({
                message: "post-start failed",
                event: "post-start",
                remediation:
                  "Fix the handler or emitter for event `post-start`, then re-run the operation that publishes it.",
              }),
            )
          : Effect.void,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    await expect(runStart(harness, routedAcceleratedPlan)).rejects.toThrow("post-start failed");
    expect(order).toEqual([]);
  });

  test("interruption after routes retains writers and sessions", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: routedAcceleratedPlan,
      onRemoveRoutes: () => order.push("remove-routes"),
      onDestroy: () => order.push("destroy"),
      onPublish: (event) => (event._tag === "post-start" ? Effect.interrupt : Effect.void),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    await expect(runStart(harness, routedAcceleratedPlan)).rejects.toThrow();
    expect(order).toEqual([]);
  });

  test("fiber interruption retains partially published routes and sessions", async () => {
    const order: string[] = [];
    let routeEntered = (): void => undefined;
    const entered = new Promise<void>((resolve) => {
      routeEntered = resolve;
    });
    const harness = makeHarness({
      plannedApp: routedAcceleratedPlan,
      afterApplyRoutes: Effect.sync(() => {
        order.push("route-applied");
        routeEntered();
      }).pipe(Effect.andThen(Effect.never)),
      onRemoveRoutes: () => order.push("remove-routes"),
      onDestroy: () => order.push("destroy"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
      },
    });
    const fiber = Effect.runFork(
      startApp(
        {},
        {
          plan: routedAcceleratedPlan,
          root: routedAcceleratedPlan.root,
          app: { kind: "user", id: routedAcceleratedPlan.id, root: routedAcceleratedPlan.root },
        },
      ).pipe(Effect.provide(harness.layer)),
    );
    await entered;
    const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(order).toEqual(["route-applied"]);
  });

  test("provider apply failure never attempts teardown of sessions or targets", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onDestroy: () => order.push("destroy"),
      destroyEffect: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "destroy",
          message: "writers remain",
          remediation: "Install or start the `lando` provider and confirm it can perform `destroy`.",
        }),
      ),
      applyEffect: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "apply",
          message: "failed",
          remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
        }),
      ),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        terminateSession: () => Effect.sync(() => order.push("terminate")),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual([]);
  });

  test("provider apply failure retains resumed persistent sessions and their target", async () => {
    const order: string[] = [];
    const existing: ReadonlyArray<FileSyncSessionInfo> = acceleratedPlan.fileSync.map((entry) => ({
      ref: FileSyncSessionRef.make(`prior-${entry.session.mountKey}`),
      app: entry.session.app,
      service: entry.session.service,
      mountKey: entry.session.mountKey,
      spec: entry.session,
      status: "paused",
      lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
    }));
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      appliedFileSyncState: "accelerated",
      onDestroy: () => order.push("destroy"),
      applyEffect: Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "apply",
          message: "failed",
          remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
        }),
      ),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: ({ mountKey }) =>
          Effect.succeed(
            mountKey === undefined ? existing : existing.filter((item) => item.mountKey === mountKey),
          ),
        resumeSession: (ref) => Effect.sync(() => order.push(`resume:${ref}`)),
        pauseSession: (ref) => Effect.sync(() => order.push(`pause:${ref}`)),
        terminateSession: () => Effect.sync(() => order.push("terminate")),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual(["resume:prior-app-mount", "resume:prior-mount-0"]);
  });

  test("failed initial flush preserves preparation before any provider apply", async () => {
    const order: string[] = [];
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: () =>
          Effect.sync(() => order.push("flush")).pipe(
            Effect.andThen(
              Effect.fail(
                new FileSyncStartError({
                  engineId: "mutagen",
                  message: "initial sync failed",
                  remediation: "Fix the reported file-sync session failure, then retry `lando start`.",
                }),
              ),
            ),
          ),
        terminateSession: () => Effect.sync(() => order.push("terminate")),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual(["prepare", "flush"]);
  });

  test("failed initial flush retains prepared targets and journal without provider rollback", async () => {
    const order: string[] = [];
    const flushFailure = new FileSyncStartError({
      engineId: "mutagen",
      message: "initial sync failed",
      remediation: "Fix the reported file-sync session failure, then retry `lando start`.",
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      onPrepareFileSync: () => order.push("prepare"),
      onApply: () => order.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: () =>
          Effect.sync(() => order.push("flush")).pipe(Effect.andThen(Effect.fail(flushFailure))),
        terminateSession: () => Effect.sync(() => order.push("terminate")),
      },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failures = Array.from(
        exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
      );
      expect(failures).toContain(flushFailure);
      await expectRetainedStart(harness, exit.cause);
    }
    expect(order).toEqual(["prepare", "flush"]);
    const pending = await Effect.runPromiseExit(
      readPendingAcceleratedStart(app).pipe(Effect.provide(harness.stateStore.layer)),
    );
    expect(pending).toMatchObject({ _tag: "Success", value: { phase: "preparing" } });
  });

  test("retained sync conflict preserves its tagged paths and remediation", async () => {
    const drift = new FileSyncDriftError({
      engineId: "mutagen",
      sessionRef: "sync-app-mount",
      conflictedPaths: ["/app/sites/default/settings.php"],
      message: "File sync has conflicting changes",
      remediation: "Resolve the conflict in Mutagen, then retry lando start.",
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: () => Effect.fail(drift),
      },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [drift],
      );
      const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(failure).toBe(drift);
      expect(failure._tag).toBe("FileSyncDriftError");
      if (failure._tag !== "FileSyncDriftError") throw new Error("Expected sync drift");
      expect(failure.conflictedPaths).toEqual(["/app/sites/default/settings.php"]);
      expect(failure.remediation).toBe("Resolve the conflict in Mutagen, then retry lando start.");
      await expectRetainedStart(harness, exit.cause);
    }
  });

  test("retained existing conflict reaches start as tagged drift", async () => {
    const first = acceleratedPlan.fileSync[0];
    if (first === undefined) throw new Error("Missing planned session");
    const sessionRef = FileSyncSessionRef.make("prior-app-mount");
    const conflictedPaths = ["/app/sites/default/settings.php"];
    const detail =
      'Mutagen session "prior-app-mount" (sync_native123) has 1 conflict. Preserve both versions. Inspect with the verified Mutagen CLI at "C:/Lando/mutagen.exe", isolated session data at "C:/Lando/session-data", helper "container-123", Docker CLI "C:/Lando/docker.exe", and Docker config "C:/Lando/docker-config".';
    const existing: FileSyncSessionInfo = {
      ref: sessionRef,
      app: first.session.app,
      service: first.session.service,
      mountKey: first.session.mountKey,
      spec: first.session,
      status: "errored",
      conflictedPaths,
      detail,
      lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
    };
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: ({ mountKey }) =>
          Effect.succeed(mountKey === undefined || mountKey === first.session.mountKey ? [existing] : []),
      },
    });
    const app = { kind: "user" as const, id: plan.id, root: plan.root };
    const exit = await Effect.runPromiseExit(
      startApp({}, { plan: acceleratedPlan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failures = Array.from(
        exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
      );
      expect(failures).toHaveLength(1);
      const failure = failures[0];
      expect(failure).toBeInstanceOf(FileSyncDriftError);
      if (!(failure instanceof FileSyncDriftError)) throw new Error("Expected drift");
      expect(failure.sessionRef).toBe(sessionRef);
      expect(failure.conflictedPaths).toEqual(conflictedPaths);
      expect(failure.remediation).toContain(detail);
      expect(failure.remediation).toContain("Retry start after the session is healthy.");
      await expectRetainedStart(harness, exit.cause);
    }
  });
  test("an earlier flush failure leaves new and unvisited existing sessions untouched", async () => {
    const order: string[] = [];
    const later = acceleratedPlan.fileSync[1];
    if (later === undefined) throw new Error("Missing later mount");
    const existing: FileSyncSessionInfo = {
      ref: FileSyncSessionRef.make("prior-mount-0"),
      app: later.session.app,
      service: later.session.service,
      mountKey: later.session.mountKey,
      spec: later.session,
      status: "running",
      lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
    };
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: ({ mountKey }) => Effect.succeed(mountKey === "app-mount" ? [] : [existing]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: () =>
          Effect.fail(
            new FileSyncStartError({
              engineId: "mutagen",
              message: "flush failed",
              remediation:
                "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
            }),
          ),
        terminateSession: () => Effect.sync(() => order.push("terminate")),
      },
    });
    await expect(runStart(harness, acceleratedPlan)).rejects.toThrow();
    expect(order).toEqual([]);
  });

  test("flush failure preserves targets without attempting fallible termination", async () => {
    const order: string[] = [];
    const flushFailure = new FileSyncStartError({
      engineId: "mutagen",
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const terminateFailure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: "sync-app-mount",
      message: "terminate failed",
      remediation:
        "Fix the reported file-sync session failure, then retry `lando stop` or terminate the named session in the engine.",
    });
    const harness = makeHarness({
      plannedApp: acceleratedPlan,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        sessionsPersistAcrossProcesses: true,
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
        createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`sync-${spec.mountKey}`)),
        flushSession: () => Effect.fail(flushFailure),
        terminateSession: () =>
          Effect.sync(() => order.push("terminate")).pipe(Effect.andThen(Effect.fail(terminateFailure))),
      },
    });
    const exit = await Effect.runPromiseExit(
      startApp(
        {},
        {
          plan: acceleratedPlan,
          root: acceleratedPlan.root,
          app: { kind: "user", id: acceleratedPlan.id, root: acceleratedPlan.root },
        },
      ).pipe(Effect.provide(harness.layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Array.from(exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error))).toEqual(
        [flushFailure],
      );
    }
    expect(order).toEqual([]);
  });
});
