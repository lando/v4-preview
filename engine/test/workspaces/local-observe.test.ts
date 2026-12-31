import { expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortNumber,
  ProviderId,
  type RouteEvidence,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  type ProviderRuntimeSnapshot,
  RouterService,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeServicePlanFixture, makeTestRouterService } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../src/services/git-host.ts";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import {
  type WorkspaceInventory,
  workspaceDetails,
  workspaceHead,
  workspaceRuntime,
} from "../../src/workspaces/local/observe.ts";
import { unavailable } from "../../src/workspaces/receipts.ts";
import { reconcileRecord } from "../../src/workspaces/settlement.ts";
import type { TargetState, TargetWorkspace } from "../../src/workspaces/state.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { scope, targetStateFor, withLocalRoot } from "./local-fixture.ts";

const providerId = ProviderId.make("lando");

const emptyInventory = (overrides: Partial<WorkspaceInventory> = {}): WorkspaceInventory => ({
  dataRoot: "/data",
  providerIds: [providerId],
  snapshots: [],
  appliedPlans: [],
  confirmedProviderIds: [],
  idleProviderIds: [],
  newerVersionIssues: [],
  appliedStateErrors: [],
  ownershipErrors: new Map(),
  unobservedHoldingsFailures: [],
  recordedOwnershipFailures: [],
  dataRootError: undefined,
  listError: undefined,
  recordedAt: () => Effect.succeed(new Set()),
  ...overrides,
});

const unavailableError = (message: string) =>
  new ProviderUnavailableError({
    providerId,
    operation: "observe",
    message,
    remediation: "Repair the provider.",
  });
const root = "/tmp/workspace-root";
const planAt = (path: string) =>
  makeAppliedAppPlanFixture({
    root: AbsolutePath.make(path),
    provider: providerId,
    identity: { appRoot: AbsolutePath.make(path), ownerKey: appIdentityKey("owner", path) },
  });

type ServiceFields = {
  readonly app?: AppId;
  readonly appRoot?: AbsolutePath;
  readonly service?: ServiceName;
  readonly publications?: ServiceRuntimeInfo["publications"];
};

const serviceRow = (
  status: ServiceRuntimeInfo["status"] = "exited",
  overrides: ServiceFields = {},
): ServiceRuntimeInfo => {
  const base = {
    app: overrides.app ?? AppId.make("app"),
    providerId,
    service: overrides.service ?? ServiceName.make("web"),
    appRoot: overrides.appRoot ?? AbsolutePath.make(root),
    publications: overrides.publications ?? { status: "missing" as const },
  };
  return { ...base, status };
};

const snapshot = (services: readonly ServiceRuntimeInfo[]): ProviderRuntimeSnapshot => ({
  providerId,
  runtimeObservation: { state: "running" },
  services: [...services],
  volumes: [],
  appliedPlans: [],
});

test.each([
  ["running", "running"],
  ["restarting", "running"],
  ["paused", "running"],
  ["unknown", "unknown"],
  ["removing", "unknown"],
  ["exited", "stopped"],
  ["absent", "stopped"],
] as const)("workspaceRuntime maps a %s service row to %s", (status, expected) => {
  const inventory = emptyInventory({
    snapshots: [snapshot([serviceRow(status)])],
    confirmedProviderIds: [providerId],
  });
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe(expected);
});

test("workspaceRuntime ignores a global service and reports absent without holders or failures", () => {
  const inventory = emptyInventory({
    snapshots: [snapshot([serviceRow("running", { app: AppId.make("global") })])],
    confirmedProviderIds: [providerId],
  });
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe("absent");
});

test.each([
  ["listError", emptyInventory({ listError: new Error("provider list failed") })],
  ["dataRootError", emptyInventory({ dataRootError: new Error("data root unreadable") })],
])("workspaceRuntime reports unknown when %s is set", (_name, inventory) => {
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe("unknown");
});

test.each([
  ["appliedStateErrors", { appliedStateErrors: [{ providerId, error: unavailableError("bad record") }] }],
  [
    "unobservedHoldingsFailures",
    {
      unobservedHoldingsFailures: [
        {
          kind: "user" as const,
          appId: "a",
          appRoot: root,
          providerId: "lando",
          error: unavailableError("silent"),
        },
      ],
      recordedAt: () => Effect.succeed(new Set(["lando"])),
    },
  ],
  [
    "newerVersionIssues",
    {
      newerVersionIssues: [
        {
          providerId,
          issue: {
            reason: "newer-version" as const,
            path: "/record",
            storedVersion: 2,
            supportedVersion: 1,
          },
          error: unavailableError("newer"),
        },
      ],
    },
  ],
  ["ownershipErrors", { ownershipErrors: new Map([[providerId, unavailableError("ownership")]]) }],
])("workspaceRuntime reports unknown with no holders and %s", (_name, failure) => {
  expect(Effect.runSync(workspaceRuntime(emptyInventory(failure), root))).toBe("unknown");
});

test.each([
  ["no provider installed", emptyInventory({ providerIds: [] }), "unknown"],
  ["no holders and no failures", emptyInventory(), "absent"],
] as const)("workspaceRuntime reports %s", (_name, inventory, expected) => {
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe(expected);
});

test.each([
  ["unconfirmed", [], "unknown"],
  ["confirmed", [providerId], "stopped"],
  ["idle", [], "stopped"],
] as const)("workspaceRuntime uses an applied-plan holder that is %s", (name, confirmed, expected) => {
  const inventory = emptyInventory({
    appliedPlans: [planAt(root)],
    confirmedProviderIds: confirmed,
    idleProviderIds: name === "idle" ? [providerId] : [],
  });
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe(expected);
});

test.each([
  ["confirmed", [providerId], "stopped"],
  ["unconfirmed", [], "unknown"],
] as const)("workspaceRuntime uses a service-row holder that is %s", (_name, confirmed, expected) => {
  const inventory = emptyInventory({
    snapshots: [snapshot([serviceRow()])],
    confirmedProviderIds: confirmed,
  });
  expect(Effect.runSync(workspaceRuntime(inventory, root))).toBe(expected);
});

test("workspaceRuntime ignores an applied plan at another root", () => {
  expect(
    Effect.runSync(workspaceRuntime(emptyInventory({ appliedPlans: [planAt("/elsewhere")] }), root)),
  ).toBe("absent");
});

const routedPlan = (path: string) => {
  const route = {
    hostname: "shop.test",
    scheme: "https" as const,
    service: ServiceName.make("web"),
    priority: 2,
    backend: { service: ServiceName.make("web"), protocol: "http" as const, port: 3000 },
  };
  const web = makeServicePlanFixture({
    name: ServiceName.make("web"),
    provider: providerId,
    endpoints: [
      {
        kind: "published",
        port: 3000,
        protocol: "http",
        name: "http",
        publication: { hostPort: 3000 },
      },
    ],
  });
  const db = makeServicePlanFixture({
    name: ServiceName.make("database"),
    provider: providerId,
    connection: {
      family: "postgres",
      port: PortNumber.make(5432),
      creds: { user: "lando", password: "secret", database: "app" },
    },
  });
  return makeAppliedAppPlanFixture({
    id: AppId.make("shop"),
    name: "shop-app",
    slug: "shop",
    root: AbsolutePath.make(path),
    identity: { appRoot: AbsolutePath.make(path), ownerKey: appIdentityKey("owner", path) },
    provider: providerId,
    services: { [web.name]: web, [db.name]: db },
    routes: [route],
  });
};

test("workspaceDetails returns the app name, active routes, and database services", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = routedPlan(root);
      const router = makeTestRouterService();
      yield* Effect.scoped(router.setup({ defaultDomain: "lndo.site" }));
      yield* router.applyRoutes(plan.routes, {
        id: plan.id,
        ownerKey: appIdentityKey("owner", root),
      });
      const inventory = emptyInventory({
        appliedPlans: [plan],
        snapshots: [
          snapshot([
            serviceRow("running", {
              app: plan.id,
              service: ServiceName.make("web"),
              publications: {
                status: "present",
                bindings: [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }],
              },
            }),
          ]),
        ],
        confirmedProviderIds: [providerId],
      });
      const details = yield* workspaceDetails(inventory, root).pipe(
        Effect.provideService(RouterService, router),
      );
      expect(details.appName).toBe("shop-app");
      expect(details.routes).toEqual(["https://shop.test:38443"]);
      expect(details.databases).toEqual([{ service: "database", copies: true }]);
    }),
  ));

test("workspaceDetails lists every database db:seed picks from and marks the ones it can copy", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const database = (name: string, family: "mongodb" | "mssql", provenance = {}) =>
        makeServicePlanFixture({
          name: ServiceName.make(name),
          provider: providerId,
          connection: {
            family,
            port: PortNumber.make(1433),
            creds: { user: "lando", password: "secret", database: "app" },
          },
          provenance,
        });
      const services = [
        database("documents", "mongodb"),
        database("reports", "mssql"),
        database("worker", "mongodb", { clonedBy: { from: "documents" } }),
        makeServicePlanFixture({
          name: ServiceName.make("app"),
          provider: providerId,
          sqlite: { path: "database/app.sqlite" },
        }),
      ];
      const plan = {
        ...routedPlan(root),
        routes: [],
        services: Object.fromEntries(services.map((service) => [service.name, service])),
      };
      const details = yield* workspaceDetails(emptyInventory({ appliedPlans: [plan] }), root).pipe(
        Effect.provideService(RouterService, RouterService.of(makeTestRouterService())),
      );
      expect(details.databases).toEqual([
        { service: "documents", copies: true },
        { service: "reports", copies: false },
        { service: "app", copies: false },
      ]);
    }),
  ));

test.each([
  ["unknown", { configuredAuthorities: [], observation: { status: "unknown" } }, undefined],
  ["missing", { configuredAuthorities: [], observation: { status: "missing" } }, []],
] as const satisfies ReadonlyArray<readonly [string, RouteEvidence, readonly string[] | undefined]>)(
  "workspaceDetails handles router evidence %s",
  (_name, evidence, expected) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const plan = routedPlan(root);
        const router = RouterService.of({
          ...makeTestRouterService(),
          observeRoutes: () => Effect.succeed(evidence),
        });
        const inventory = emptyInventory({
          appliedPlans: [plan],
          snapshots: [snapshot([serviceRow("running", { app: plan.id, service: ServiceName.make("web") })])],
          confirmedProviderIds: [providerId],
        });
        const details = yield* workspaceDetails(inventory, root).pipe(
          Effect.provideService(RouterService, router),
        );
        if (expected === undefined) expect(details.routes).toBeUndefined();
        else expect(details.routes).toEqual([...expected]);
      }),
    ),
);

test.each([
  ["no provider was read", { providerIds: [], listError: "broken" }, undefined],
  ["applied state is unreadable", { appliedStateErrors: [{ providerId, error: "broken" }] }, undefined],
  ["nothing is applied", {}, []],
] as const)("workspaceDetails reports routes when %s", (_name, overrides, expected) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const details = yield* workspaceDetails(emptyInventory(overrides), root);
      expect(details.routes).toEqual(expected === undefined ? undefined : [...expected]);
    }),
  ),
);

const lifecycleFor = (
  seen: WorkspaceObservation | "skip",
): import("../../src/workspaces/capabilities.ts").WorkspaceLifecycleCapability => ({
  perform: () => Effect.fail(unavailable()),
  evidence: () => Effect.fail(unavailable()),
  resolveMaintenanceStop: () => Effect.fail(unavailable()),
  authorizeStart: () => Effect.fail(unavailable()),
  observe: () => (seen === "skip" ? Effect.fail(unavailable()) : Effect.succeed(seen)),
  guardRemoval: () => Effect.fail(unavailable()),
  authorizeUse: () => Effect.fail(unavailable()),
});

const observed = {
  running: { runtime: "running" } as const,
  stopped: { runtime: "stopped", drained: false } as const,
  absent: { runtime: "absent", drained: true } as const,
  unknown: { runtime: "unknown" } as const,
};

const seedTarget = (state: TargetState) =>
  Effect.gen(function* () {
    const bucket = yield* openWorkspaceTarget;
    yield* bucket.set(state);
    return bucket;
  });

const withWorkspaceLock = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const store = yield* StateStore;
    return yield* store.withLock(`workspace-${id}`, effect, { mode: "exclusive", timeoutMs: 0 });
  });

type OverlayCase = {
  readonly name: string;
  readonly recorded: TargetWorkspace["state"];
  readonly reason?: string;
  readonly checkout?: boolean;
  readonly seen: "running" | "stopped" | "absent" | "unknown" | "skip";
  readonly live?: boolean;
  readonly expected: TargetWorkspace["state"];
  readonly fresh: boolean;
};

const overlayCases: readonly OverlayCase[] = [
  { name: "running seen running", recorded: "running", seen: "running", expected: "running", fresh: true },
  { name: "running seen stopped", recorded: "running", seen: "stopped", expected: "stopped", fresh: true },
  { name: "running seen absent", recorded: "running", seen: "absent", expected: "stopped", fresh: true },
  { name: "running seen unknown", recorded: "running", seen: "unknown", expected: "running", fresh: false },
  {
    name: "stopped with reason seen running drops the reason",
    recorded: "stopped",
    reason: "approval-required",
    seen: "running",
    expected: "running",
    fresh: true,
  },
  {
    name: "stopped with reason seen stopped keeps the reason",
    recorded: "stopped",
    reason: "approval-required",
    seen: "stopped",
    expected: "stopped",
    fresh: true,
  },
  {
    name: "stopped seen unknown is recorded and keeps the reason",
    recorded: "stopped",
    reason: "approval-required",
    seen: "unknown",
    expected: "stopped",
    fresh: false,
  },
  {
    name: "stopped without a folder",
    recorded: "stopped",
    checkout: false,
    seen: "skip",
    expected: "stopped",
    fresh: false,
  },
  {
    name: "creating seen running while an owner runs",
    recorded: "creating",
    seen: "running",
    live: true,
    expected: "creating",
    fresh: true,
  },
  {
    name: "creating seen stopped while an owner runs",
    recorded: "creating",
    seen: "stopped",
    live: true,
    expected: "creating",
    fresh: true,
  },
  {
    name: "creating seen unknown while an owner runs",
    recorded: "creating",
    seen: "unknown",
    live: true,
    expected: "creating",
    fresh: false,
  },
  {
    name: "creating without a folder",
    recorded: "creating",
    checkout: false,
    seen: "skip",
    live: true,
    expected: "creating",
    fresh: false,
  },
  {
    name: "starting seen running while an owner runs",
    recorded: "starting",
    seen: "running",
    live: true,
    expected: "starting",
    fresh: true,
  },
  {
    name: "stopping seen stopped while an owner runs",
    recorded: "stopping",
    seen: "stopped",
    live: true,
    expected: "stopping",
    fresh: true,
  },
  {
    name: "starting seen unknown while an owner runs",
    recorded: "starting",
    seen: "unknown",
    live: true,
    expected: "starting",
    fresh: false,
  },
  {
    name: "stopping seen running while an owner runs",
    recorded: "stopping",
    seen: "running",
    live: true,
    expected: "stopping",
    fresh: true,
  },
  {
    name: "removing seen stopped while an owner runs",
    recorded: "removing",
    seen: "stopped",
    live: true,
    expected: "removing",
    fresh: true,
  },
  {
    name: "partial without a folder",
    recorded: "partial",
    checkout: false,
    seen: "skip",
    expected: "partial",
    fresh: false,
  },
  {
    name: "partial seen stopped",
    recorded: "partial",
    seen: "stopped",
    expected: "partial",
    fresh: true,
  },
  {
    name: "removing seen unknown while an owner runs",
    recorded: "removing",
    seen: "unknown",
    live: true,
    expected: "removing",
    fresh: false,
  },
  {
    name: "partial seen running",
    recorded: "partial",
    seen: "running",
    expected: "partial",
    fresh: true,
  },
  {
    name: "partial seen unknown",
    recorded: "partial",
    seen: "unknown",
    expected: "partial",
    fresh: false,
  },
];

test.each(overlayCases)("overlay: $name", (input) =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const seeded = targetStateFor(fixture.root, {
        state: input.recorded,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.checkout === undefined ? {} : { checkout: input.checkout }),
      });
      const bucket = yield* seedTarget(seeded.state);
      const original = yield* Effect.promise(() => readFile(bucket.path, "utf8"));
      const target = yield* makeWorkspaceTarget({
        lifecycle: lifecycleFor(input.seen === "skip" ? "skip" : observed[input.seen]),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: fixture.root } as const;
      const read = Effect.gen(function* () {
        const status = yield* target.status({
          origin,
          scope,
          workspaceId: seeded.workspace.id,
          requestId: seeded.requestId,
        });
        const rows = yield* target.list({ origin, scope });
        return { status, rows };
      });
      const { status, rows } =
        input.live === true ? yield* withWorkspaceLock(seeded.workspace.id, read) : yield* read;
      const keepsReason = input.reason !== undefined && input.expected === "stopped";
      expect(status.workspace).toMatchObject({
        state: input.expected,
        fresh: input.fresh,
        ...(keepsReason ? { reason: input.reason } : {}),
      });
      if (!keepsReason) expect(status.workspace?.reason).toBeUndefined();
      expect(yield* Effect.promise(() => readFile(bucket.path, "utf8"))).toBe(original);
      expect(rows[0]).toMatchObject({ state: input.expected, fresh: input.fresh });
    }),
  ),
);

test("list and status write nothing to target.json", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const seeded = targetStateFor(fixture.root, { state: "running" });
      const bucket = yield* seedTarget(seeded.state);
      const before = yield* Effect.promise(() => readFile(bucket.path, "utf8"));
      const locks = join(fixture.root, "data", "operation-locks");
      const locksBefore = yield* Effect.promise(async () => {
        const info = await stat(locks).catch(() => undefined);
        return info === undefined ? [] : (await readdir(locks, { recursive: true })).sort();
      });
      const target = yield* makeWorkspaceTarget({
        lifecycle: lifecycleFor(observed.running),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: fixture.root } as const;
      yield* target.list({ origin, scope });
      yield* target.status({ origin, scope, workspaceId: seeded.workspace.id, requestId: seeded.requestId });
      expect(yield* Effect.promise(() => readFile(bucket.path, "utf8"))).toBe(before);
      const locksAfter = yield* Effect.promise(async () => {
        const info = await stat(locks).catch(() => undefined);
        return info === undefined ? [] : (await readdir(locks, { recursive: true })).sort();
      });
      expect(locksAfter).toEqual(locksBefore);
    }),
  ));

test("a dead owner reads partial with the start choice and leaves target bytes alone", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const seeded = targetStateFor(fixture.root, { state: "creating" });
      const bucket = yield* seedTarget(seeded.state);
      const before = yield* Effect.promise(() => readFile(bucket.path, "utf8"));
      const target = yield* makeWorkspaceTarget({
        lifecycle: lifecycleFor(observed.running),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: fixture.root } as const;
      const status = yield* target.status({
        origin,
        scope,
        workspaceId: seeded.workspace.id,
        requestId: seeded.requestId,
      });
      expect(status.workspace).toMatchObject({ state: "partial" });
      expect(status.next).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "supersede",
            id: "apps:workspace:start",
            args: { workspace: seeded.workspace.id },
          }),
        ]),
      );
      expect(yield* Effect.promise(() => readFile(bucket.path, "utf8"))).toBe(before);
      expect((yield* target.list({ origin, scope }))[0]).toMatchObject({ state: "partial" });
    }),
  ));

test("a live owner keeps a creating row creating", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const seeded = targetStateFor(fixture.root, { state: "creating" });
      yield* seedTarget(seeded.state);
      const target = yield* makeWorkspaceTarget({
        lifecycle: lifecycleFor(observed.running),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: fixture.root } as const;
      const status = yield* withWorkspaceLock(
        seeded.workspace.id,
        target.status({
          origin,
          scope,
          workspaceId: seeded.workspace.id,
          requestId: seeded.requestId,
        }),
      );
      expect(status.workspace).toMatchObject({ state: "creating" });
      expect(status.next.some(({ id }) => id === "apps:workspace:start")).toBe(false);
    }),
  ));

const childProcessOf = (
  value: unknown,
): value is {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
} => {
  if (typeof value !== "object" || value === null) return false;
  if (!("pid" in value) || typeof value.pid !== "number") return false;
  if (!("exitCode" in value) || (value.exitCode !== null && typeof value.exitCode !== "number")) return false;
  return "signalCode" in value && (value.signalCode === null || typeof value.signalCode === "string");
};

test.skipIf(process.platform === "win32" || Bun.which("git") === null || Bun.which("mkfifo") === null)(
  "workspaceHead gives up on a stalled Git config and stops its child",
  () =>
    withLocalRoot((fixture) =>
      Effect.gen(function* () {
        const repo = join(fixture.root, "repo");
        yield* Effect.promise(() => mkdir(repo, { recursive: true }));
        const init = Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", repo], {
          cwd: fixture.root,
          env: fixture.env,
        });
        expect(init.exitCode, init.stderr.toString()).toBe(0);
        const host = yield* makeEngineGitHost();
        const pin = yield* pinGitWorktree(host, repo);
        const fifo = join(repo, "stalled-include");
        const fifoResult = Bun.spawnSync(["mkfifo", fifo], { cwd: fixture.root, env: fixture.env });
        expect(fifoResult.exitCode, fifoResult.stderr.toString()).toBe(0);
        yield* Effect.promise(() =>
          appendFile(join(repo, ".git", "config"), `\n[include]\n\tpath = ${JSON.stringify(fifo)}\n`),
        );
        const seeded = targetStateFor(fixture.root, { state: "running" });
        const workspace = { ...seeded.workspace, checkout: pin };
        const spawn = spyOn(Bun, "spawn");
        const started = performance.now();
        try {
          const failure = yield* Effect.flip(workspaceHead(host, 1000)(workspace));
          expect(failure).toMatchObject({
            _tag: "WorkspaceUnavailableError",
            reason: "prerequisite-missing",
          });
          expect(performance.now() - started).toBeLessThan(5000);
          const children = spawn.mock.results.flatMap((result) =>
            childProcessOf(result.value) ? [result.value] : [],
          );
          expect(children.length).toBeGreaterThanOrEqual(1);
          for (const child of children) {
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
            expect(() => process.kill(child.pid, 0)).toThrow();
          }
        } finally {
          for (const result of spawn.mock.results) {
            if (!childProcessOf(result.value)) continue;
            try {
              process.kill(result.value.pid, "SIGKILL");
            } catch {
              // The child already stopped.
            }
          }
          spawn.mockRestore();
        }
      }),
    ),
  10_000,
);

test("adopting a running workspace clears its recorded reason", () =>
  withLocalRoot((fixture) =>
    Effect.gen(function* () {
      const seeded = targetStateFor(fixture.root, {
        state: "stopped",
        reason: "approval-required",
      });
      const bucket = yield* seedTarget(seeded.state);
      yield* reconcileRecord(bucket, seeded.workspace, { runtime: "running" });
      const stored = yield* bucket.get;
      expect(stored?.workspaces[0]).toMatchObject({ state: "running" });
      expect(stored?.workspaces[0]?.reason).toBeUndefined();
    }),
  ));
