import { expect, test } from "bun:test";
import {
  type AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect } from "effect";
import {
  beginOrResumeAcceleratedStart,
  openJournal,
  readJournal,
  resolvePendingAcceleratedStart,
} from "../../src/operations/accelerated-start-journal.ts";
import {
  PENDING_START_VERSION,
  type PendingStart,
  pendingStartBucketSpec,
  recordedStartCommand,
  sameStartIdentity,
} from "../../src/operations/accelerated-start-record.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { selectParkedStartPlan } from "../../src/operations/parked-start.ts";
import { startApp, startAppForTarget } from "../../src/operations/start.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { acceleratedPlan, app, recoveryHarness } from "./accelerated-start-recovery-support.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";

const db = ServiceName.make("db");
const scheduler = ServiceName.make("web-scheduler");
const plain = (name: ServiceName, extras: Pick<Partial<ServicePlan>, "dependsOn" | "provenance"> = {}) => ({
  ...web,
  name,
  endpoints: [],
  mounts: [],
  dependsOn: [],
  ...extras,
});
const acceleratedWeb = acceleratedPlan.services[web.name];
if (acceleratedWeb === undefined) throw new TypeError("fixture requires web");
/** web waits for db and has a generated schedule companion. */
const fullPlan = (withCompanion: boolean): AppPlan =>
  makeAppPlanFixture({
    ...acceleratedPlan,
    services: {
      [db]: plain(db),
      [web.name]: makeServicePlanFixture({
        ...acceleratedWeb,
        dependsOn: [{ service: db, condition: "service_started", required: true }],
      }),
      ...(withCompanion
        ? {
            [scheduler]: plain(scheduler, {
              dependsOn: [{ service: web.name, condition: "service_started", required: true }],
              provenance: {
                [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: String(web.name) },
              },
            }),
          }
        : {}),
    },
    primaryService: acceleratedPlan.primaryService,
  });

/** Records the journal a `lando start -s web --park` attempt writes, then stops before applying. */
const pendingParkedAttempt = (desired: AppPlan) =>
  Effect.gen(function* () {
    const selected = yield* selectParkedStartPlan(desired, [web.name]);
    const services = Object.values(selected.services).map(({ name }) => name);
    return yield* beginOrResumeAcceleratedStart(selected, app, services);
  });

type Harness = ReturnType<typeof makeHarness>;

/** Rewrites the stored journal bytes, as a hand edit or a foreign writer would. */
const rewriteJournal = (harness: Harness, change: (record: PendingStart) => unknown) =>
  Effect.gen(function* () {
    const { path } = yield* openJournal(app);
    const bytes = yield* harness.stateStore.readRaw(path);
    if (bytes === null) return yield* Effect.die("expected a pending journal");
    const frame = JSON.parse(new TextDecoder().decode(bytes));
    yield* harness.stateStore.writeRaw(path, JSON.stringify({ ...frame, data: change(frame.data) }));
    return path;
  });

test("a version 2 journal reads as not parked", () => {
  const spec = pendingStartBucketSpec("key");
  const v2 = {
    attemptId: "a",
    appId: "app",
    appRoot: "/app",
    providerId: "test",
    engineId: "mutagen",
    mountPlanDigest: "d",
    services: ["web"],
    phase: "preparing",
    targets: [],
    sessions: [],
  };
  const migrated = spec.onVersionMismatch(v2, 2);
  expect(spec.version).toBe(PENDING_START_VERSION);
  expect(migrated.parkedServices).toBeUndefined();
  expect(recordedStartCommand(migrated)).toBe("lando start -s web");
});

test("a parked pending attempt resumes parked with exactly its recorded names", async () => {
  const desired = fullPlan(true);
  const harness = makeHarness({ plannedApp: desired });
  const resolved = await Effect.runPromise(
    pendingParkedAttempt(desired).pipe(
      Effect.andThen(resolvePendingAcceleratedStart(app, desired)),
      Effect.provide(harness.layer),
    ),
  );
  if (resolved === null) throw new Error("expected the pending parked attempt");
  expect(resolved.record).toMatchObject({ services: [db, web.name], parkedServices: [web.name] });
  expect(Object.keys(resolved.plan.services)).toEqual([db, web.name]);
  expect(resolved.plan.services[web.name]?.parked).toBe(true);
  expect(resolved.plan.services[db]?.parked).toBeUndefined();
  expect(recordedStartCommand(resolved.record)).toBe("lando start -s web --park");
});

test("the same services with a different parked set are not the same attempt", async () => {
  const desired = fullPlan(false);
  const harness = makeHarness({ plannedApp: desired });
  const target = { plan: desired, root: desired.root, app };
  const result = await Effect.runPromise(
    pendingParkedAttempt(desired).pipe(
      Effect.tap((pending) =>
        Effect.sync(() => {
          const { parkedServices: _parked, ...unparked } = pending.record;
          expect(sameStartIdentity(pending.record, unparked)).toBe(false);
        }),
      ),
      Effect.andThen(
        startAppForTarget({ services: [web.name] }, target, undefined, { pendingStartPolicy: "same-scope" }),
      ),
      Effect.provide(harness.layer),
      Effect.flip,
    ),
  );
  expect(result).toMatchObject({
    _tag: "PendingStartScopeError",
    message: expect.stringContaining("`lando start -s web --park`"),
  });
});

const contradictions = [
  { name: "an empty parked set", change: (record: PendingStart) => ({ ...record, parkedServices: [] }) },
  {
    name: "a parked set without a selection",
    change: ({ services: _services, ...record }: PendingStart) => record,
  },
  {
    name: "a parked service outside the selection",
    change: (record: PendingStart) => ({ ...record, parkedServices: ["other"] }),
  },
  {
    name: "a completed parked set without a selection",
    change: ({ services: _services, ...record }: PendingStart) => ({ ...record, phase: "completed" }),
  },
];

test.each(contradictions)("every journal read refuses a record with $name", async ({ change }) => {
  const desired = fullPlan(false);
  const harness = makeHarness({ plannedApp: desired });
  const errors = await Effect.runPromise(
    pendingParkedAttempt(desired).pipe(
      Effect.andThen(rewriteJournal(harness, change)),
      Effect.andThen(
        Effect.all([
          Effect.flip(readJournal(app)),
          Effect.flip(resolvePendingAcceleratedStart(app, desired)),
        ]),
      ),
      Effect.provide(harness.layer),
    ),
  );
  const [read, resolved] = errors;
  expect(read).toMatchObject({ _tag: "FileSyncStartError" });
  expect(resolved).toMatchObject({ _tag: "FileSyncStartError" });
});

test.each([
  { name: "corrupt", change: () => "{" },
  { name: "contradictory", change: ({ services: _services, ...record }: PendingStart) => record },
])("destroy treats a $name journal alike: it refuses and keeps the journal", async ({ change }) => {
  const desired = fullPlan(false);
  const harness = makeHarness({ plannedApp: desired });
  const { error, kept } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* pendingParkedAttempt(desired);
      const path = yield* rewriteJournal(harness, change);
      const error = yield* Effect.flip(destroyApp({}, { plan: desired, root: desired.root, app }));
      return { error, kept: (yield* harness.stateStore.readRaw(path)) !== null };
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(error).toMatchObject({ _tag: "FileSyncStopError" });
  expect(kept).toBe(true);
});

test.each([
  { name: "its recorded command", options: { services: [web.name], park: true } },
  { name: "a plain start", options: {} },
])("an unfinished parked attempt recovers parked through $name", async ({ options }) => {
  const desired = fullPlan(true);
  const selected = await Effect.runPromise(selectParkedStartPlan(desired, [web.name]));
  const provider = makeTestRuntimeProvider();
  const applied: AppPlan[] = [];
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "apply-intent",
      attempt: { plan: selected, services: Object.values(selected.services).map(({ name }) => name) },
      harnessOptions: {
        plannedApp: desired,
        apply: (plan, applyOptions) =>
          Effect.sync(() => applied.push(plan)).pipe(Effect.andThen(provider.apply(plan, applyOptions))),
        inspect: provider.inspect,
        providerOverrides: { list: provider.list },
      },
    }),
  );
  const target = { plan: desired, root: desired.root, app };
  const { pending, parked } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* startApp(options, target);
      const parked = yield* provider.inspect({ app: desired.id, service: web.name });
      return { pending: (yield* readJournal(app)).pending, parked };
    }).pipe(Effect.provide(harness.layer)),
  );
  // The resume applies exactly the recorded attempt: web parked, db normal, the companion not started.
  const [resume] = applied;
  expect(Object.keys(resume?.services ?? {}).sort()).toEqual([db, web.name].sort());
  expect(resume?.services[web.name]?.parked).toBe(true);
  expect(resume?.services[db]?.parked).toBeUndefined();
  expect(pending).toBeNull();
  // The recorded command leaves web parked; a plain start then runs web's own process.
  expect(parked).toMatchObject({ status: "running", ...("park" in options ? { parked: true } : {}) });
  if (!("park" in options)) expect(parked.parked).toBeUndefined();
});

test.each([1, 2, 3])("legacy v%d drops storage claims and upgrades on write", async (version) => {
  const harness = await Effect.runPromise(recoveryHarness({ phase: "preparing" }));
  const versionOnDisk = Effect.gen(function* () {
    const bytes = yield* harness.stateStore.readRaw((yield* openJournal(app)).path);
    return bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes)).version;
  });
  const versions = await Effect.runPromise(
    Effect.gen(function* () {
      const path = (yield* openJournal(app)).path;
      const bytes = yield* harness.stateStore.readRaw(path);
      if (bytes === null) return yield* Effect.die("expected a pending journal");
      const { data } = JSON.parse(new TextDecoder().decode(bytes));
      const { identity } = podmanStorage("unix:///podman.sock");
      yield* harness.stateStore.writeRaw(
        path,
        JSON.stringify({ version, data: { ...data, engineIdentity: identity } }),
      );
      const read = (yield* readJournal(app)).pending;
      const afterRead = yield* versionOnDisk;
      const attempt = yield* beginOrResumeAcceleratedStart(acceleratedPlan, app);
      yield* attempt.advance("record-sessions");
      return { read, afterRead, afterWrite: yield* versionOnDisk };
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(versions.read?.parkedServices).toBeUndefined();
  expect(versions.read?.engineIdentity).toBeUndefined();
  expect(versions.afterRead).toBe(version);
  expect(versions.afterWrite).toBe(4);
});
