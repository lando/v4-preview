import { expect, test } from "bun:test";
import { join } from "node:path";
import { GLOBAL_CACHE_OWNER } from "@lando/container-runtime/volume-ownership";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type LandofileEvents,
  PortablePath,
  type VolumeCreationFact,
  type VolumeIdentity,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  type EphemeralServiceTarget,
  type ExecChunk,
  PathsService,
  type ProviderError,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Deferred, Effect, Layer, Result, Stream } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { RECREATED_DATA_VOLUME_CODE } from "../../src/lifecycle/recreated-volumes.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import {
  type IncompleteStartVerb,
  withIncompleteStartNotice,
} from "../../src/operations/start-incomplete-notice.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as ProviderExec from "../../src/services/tooling-engine.ts";
import { harnessCapabilities, makeHarness, plan, web } from "./start-progress-topology-support.ts";
import {
  dbStore,
  desired,
  fixture,
  resetDb,
  resetProvider,
  target as resetTarget,
} from "./storage-reset-app-support.ts";

const root = AbsolutePath.make(makeProcessTestDir("lando-test-ephemeral-volumes-"));
// The halt phase takes its steps from the Landofile at the app root, so one has to exist there.
await Bun.write(join(root, ".lando.yml"), "name: test-start\n");

const mount = (store: string, target: string) => ({
  type: "volume" as const,
  store,
  target: PortablePath.make(target),
  origin: "service" as const,
  readOnly: false,
});
const step = { cmd: "seed", service: String(web.name), ephemeral: true };

const sharedCache = "lando-cache-npm";

const appWith = (events: LandofileEvents, mountsCache = false): AppPlan =>
  withProjectEvents(
    makeAppPlanFixture({
      ...plan,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: plan.name },
      services: {
        [web.name]: makeServicePlanFixture({
          ...web,
          mounts: [
            ...(mountsCache ? [mount(sharedCache, "/cache")] : []),
            mount("web-home", "/home/node"),
            mount("web-data", "/data"),
          ],
        }),
      },
      stores: [
        ...(mountsCache ? [{ name: sharedCache, scope: "global" as const, kind: "cache" as const }] : []),
        { name: "web-home", scope: "service", kind: "data" },
        { name: "web-data", scope: "app", kind: "data" },
      ],
      primaryService: plan.primaryService,
    }),
    events,
  );

/** An engine whose volumes only exist once a step or an apply creates them. */
const engine = () => {
  const volumes = new Map<string, VolumeIdentity>();
  const put = (store: string, overrides: Partial<VolumeIdentity> = {}): VolumeIdentity => {
    const identity: VolumeIdentity = {
      coordinationKey: JSON.stringify(["endpoint:test", store]),
      nativeName: store,
      generation: crypto.randomUUID(),
      ownerRoot: store === sharedCache ? GLOBAL_CACHE_OWNER : root,
      origin: "created",
      ...overrides,
    };
    volumes.set(store, identity);
    return identity;
  };
  const createMissing = Effect.fnUntraced(function* (
    stores: ReadonlyArray<string>,
    report: ((fact: VolumeCreationFact) => Effect.Effect<void, ProviderError>) | undefined,
  ) {
    const created: VolumeCreationFact[] = [];
    for (const store of stores) {
      if (volumes.has(store)) continue;
      const { nativeName, generation, ownerRoot } = put(store);
      const fact = { nativeName, generation, ownerRoot };
      yield* report?.(fact) ?? Effect.void;
      created.push(fact);
    }
    return created;
  });
  const generations = () =>
    Object.fromEntries([...volumes].map(([store, { generation }]) => [store, generation]));
  const locateVolume: RuntimeProviderShape["locateVolume"] = ({ store }) =>
    Effect.sync(() => {
      const identity = volumes.get(store);
      const location = { coordinationKey: JSON.stringify(["endpoint:test", store]), nativeName: store };
      return identity === undefined
        ? { ...location, presence: "absent" as const }
        : { ...location, presence: "present" as const, identity };
    });
  return { volumes, put, createMissing, generations, locateVolume };
};

const mountedStores = ({ plan, service }: EphemeralServiceTarget) =>
  Object.values(plan.services)
    .filter(({ name }) => name === service)
    .flatMap(({ mounts }) => mounts.flatMap((entry) => (entry.type === "volume" ? [entry.store] : [])));

const applyFailure = new ProviderUnavailableError({
  providerId: "lando",
  operation: "apply",
  message: "The engine stopped answering.",
  remediation: "Check the container engine.",
});

type Operation = (
  target: ResolvedAppTarget,
) => Effect.Effect<
  unknown,
  { readonly _tag: string },
  Layer.Success<ReturnType<typeof makeHarness>["layer"]> | PathsService
>;

const run = async (
  operation: Operation,
  events: LandofileEvents,
  options: {
    /** The app has an applied plan, although its volumes are gone. */
    readonly recorded?: boolean;
    /** Runs when the operation builds, which is after its `pre-start` steps. */
    readonly beforeApply?: (running: ReturnType<typeof engine>) => void;
    /** Volumes that exist before the operation starts. */
    readonly existing?: ReadonlyArray<string>;
    /** How the numbered step ends once its container has the volumes; an interrupt stops the operation. */
    readonly stepEnds?: { readonly step: number; readonly by: "failure" | "interrupt" };
    /** The engine answers for another volume when Lando records a creation. */
    readonly unverifiable?: boolean;
    readonly applyFails?: boolean;
    /** The service also mounts a cache every app shares. */
    readonly mountsCache?: boolean;
    readonly verb?: IncompleteStartVerb;
  } = {},
) => {
  const app = appWith(events, options.mountsCache);
  const running = engine();
  for (const store of options.existing ?? []) running.put(store);
  const interrupted = Deferred.makeUnsafe<void>();
  const commandWarnings = makeCommandWarnings({ failureNotices: true });
  const steps: Array<Record<string, string>> = [];
  const applied: Array<Record<string, string>> = [];
  let stepBuilds = 0;
  const harness = makeHarness({
    plannedApp: app,
    ...(options.recorded === true
      ? { appliedPlans: [app], resolveAppliedPlan: () => Effect.succeed(app) }
      : { appliedPlans: [], resolveAppliedPlan: () => Effect.succeed(undefined) }),
    onBuild: () => {
      // Each step builds its service before it runs; the next build is the operation's own.
      if (stepBuilds++ === (events["pre-start"]?.length ?? 0)) options.beforeApply?.(running);
    },
    locateVolume: (ref) =>
      running
        .locateVolume(ref)
        .pipe(
          Effect.map((found) =>
            options.unverifiable === true && found.identity !== undefined
              ? { ...found, identity: { ...found.identity, generation: "another" } }
              : found,
          ),
        ),
    providerOverrides: {
      capabilities: { ...harnessCapabilities, ephemeralServiceRun: true },
      runEphemeralService: (target) =>
        Stream.unwrap(
          running.createMissing(mountedStores(target), target.onVolumeCreated).pipe(
            Effect.flatMap(() => {
              steps.push(running.generations());
              const ends = options.stepEnds?.step === steps.length ? options.stepEnds.by : undefined;
              if (ends === "interrupt")
                return Deferred.succeed(interrupted, undefined).pipe(Effect.andThen(Effect.never));
              return Effect.succeed(
                Stream.make<ReadonlyArray<ExecChunk>>({ exitCode: ends === "failure" ? 1 : 0 }),
              );
            }),
          ),
        ),
    },
    apply: (plan, applyOptions) =>
      running
        .createMissing(
          plan.stores.map(({ name }) => name),
          applyOptions.onVolumeCreated,
        )
        .pipe(
          Effect.flatMap((createdVolumes) => {
            applied.push(running.generations());
            return options.applyFails === true
              ? Effect.fail(applyFailure)
              : Effect.succeed({ changed: true, createdVolumes });
          }),
        ),
  });
  const result = await Effect.runPromise(
    withIncompleteStartNotice(operation({ plan: app, root, app: { kind: "user", id: app.id, root } }), {
      verb: options.verb ?? "start",
    }).pipe(
      Effect.provideService(CommandWarnings, commandWarnings),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: harness.userDataRoot })),
      Effect.provide(ProviderExec.layer.pipe(Layer.provideMerge(harness.layer))),
      Effect.result,
      Effect.raceFirst(Deferred.await(interrupted).pipe(Effect.as(Result.fail({ _tag: "Interrupted" })))),
    ),
  );
  const notices = await Effect.runPromise(commandWarnings.failureNotices);
  const warnings = harness.events.filter((event) => event._tag === "message.warn");
  return { result, steps, applied, running, warnings, notices, stateStore: harness.stateStore.service };
};

const operations: Readonly<Record<string, Operation>> = {
  start: (target) => startApp({}, target),
  "selected start": (target) => startApp({ services: [web.name] }, target),
  restart: (target) => restartApp({}, target),
  rebuild: (target) => rebuildApp({}, target),
};

test.each(Object.keys(operations))(
  "the first %s keeps the volumes its ephemeral steps created",
  async (name) => {
    const operation = operations[name];
    if (operation === undefined) throw new Error(`No operation ${name}.`);
    const { result, steps, applied, running, warnings, stateStore } = await run(operation, {
      "pre-start": [step, step],
      "post-start": [step],
    });

    if (Result.isFailure(result)) throw result.failure;
    expect(steps).toHaveLength(3);
    expect(Object.keys(steps[0] ?? {})).toEqual(["web-home", "web-data"]);
    expect(steps[1]).toEqual(steps[0]);
    expect(applied).toEqual(steps.slice(0, 1));
    expect(steps[2]).toEqual(steps[0]);
    expect(warnings).toEqual([]);
    for (const identity of running.volumes.values()) {
      const receipt = await Effect.runPromise(volumeInitialization(stateStore, identity));
      expect((await Effect.runPromise(receipt.read))?.state._tag).toBe("fresh");
    }
  },
);

test("an ephemeral post-start step runs on the volumes the first start's apply created", async () => {
  const { result, steps, applied, warnings } = await run((target) => startApp({}, target), {
    "post-start": [step],
  });

  if (Result.isFailure(result)) throw result.failure;
  expect(warnings).toEqual([]);
  expect(steps).toEqual(applied);
});

test("a step that recreates a recorded data volume is reported like an apply that does", async () => {
  const { result, warnings } = await run(
    (target) => startApp({}, target),
    { "pre-start": [step] },
    { recorded: true },
  );

  if (Result.isFailure(result)) throw result.failure;
  expect(warnings.map(({ code, context }) => [code, context?.volume])).toEqual([
    [RECREATED_DATA_VOLUME_CODE, "web-home"],
    [RECREATED_DATA_VOLUME_CODE, "web-data"],
  ]);
});

const resetWithStep = async (
  options: { readonly stepFails?: boolean; readonly applyFails?: boolean } = {},
) => {
  const wanted = withProjectEvents(desired, {
    "pre-start": [{ cmd: "seed", service: "db", ephemeral: true }],
  });
  const provider = resetProvider();
  const commandWarnings = makeCommandWarnings({ failureNotices: true });
  const stepGenerations: Array<string | undefined> = [];
  const { layer, generation } = fixture({
    wanted,
    prior: null,
    provider,
    harness: {
      ...(options.applyFails === true ? { apply: () => Effect.fail(applyFailure) } : {}),
      providerOverrides: {
        capabilities: { ...harnessCapabilities, ephemeralServiceRun: true },
        runEphemeralService: ({ plan, onVolumeCreated }) =>
          Stream.unwrap(
            Effect.scoped(
              provider.apply(
                { ...wanted, services: {}, stores: plan.stores.filter(({ name }) => name === dbStore) },
                { reconcile: false, ...(onVolumeCreated === undefined ? {} : { onVolumeCreated }) },
              ),
            ).pipe(
              Effect.andThen(Effect.promise(() => generation(dbStore))),
              Effect.map((created) => {
                stepGenerations.push(created);
                return Stream.make<ReadonlyArray<ExecChunk>>({
                  exitCode: options.stepFails === true ? 1 : 0,
                });
              }),
            ),
          ),
      },
    },
  });
  const result = await Effect.runPromise(
    withIncompleteStartNotice(resetAppStorage(resetDb, { ...resetTarget, plan: wanted }), {
      verb: "storage:reset",
      services: ["db"],
    }).pipe(
      Effect.provideService(CommandWarnings, commandWarnings),
      Effect.provide(ProviderExec.layer.pipe(Layer.provideMerge(layer))),
      Effect.result,
    ),
  );
  const notices = await Effect.runPromise(commandWarnings.failureNotices);
  return { result, stepGenerations, generation, notices };
};

test("a storage reset replaces the volume its own pre-start step created", async () => {
  const { result, stepGenerations, generation } = await resetWithStep();

  if (Result.isFailure(result)) throw result.failure;
  expect(result.success.storage.reset).toMatchObject([{ store: dbStore, fresh: "created" }]);
  expect(stepGenerations[0]).toBeString();
  expect(await generation(dbStore)).not.toBe(stepGenerations[0]);
});

test("a storage reset whose step fails names the volume the step created", async () => {
  const { notices } = await resetWithStep({ stepFails: true });

  expect(notices).toEqual([
    "Storage reset did not complete. Volumes created by event steps: db-data. No other app resources changed. Fix the reported error, then run `lando storage:reset -s db`.",
  ]);
});

test("a storage reset that deleted its step's volume does not list it as created by the step", async () => {
  const { notices } = await resetWithStep({ applyFails: true });

  expect(notices).toEqual([expect.stringContaining("Storage already deleted: db-data.")]);
  expect(notices[0]).not.toContain("Volumes created by event steps");
});

test.each([
  { verb: "start", event: "pre-start", label: "Start" },
  { verb: "restart", event: "pre-restart", label: "Restart" },
  { verb: "rebuild", event: "pre-rebuild", label: "Rebuild" },
] as const)("a $verb whose step fails names the volumes the step created", async ({ verb, event, label }) => {
  const operation = operations[verb];
  if (operation === undefined) throw new Error(`No operation ${verb}.`);
  const { notices } = await run(
    operation,
    { [event]: [step] },
    { verb, stepEnds: { step: 1, by: "failure" } },
  );

  expect(notices).toEqual([
    `${label} did not complete. Volumes created by event steps: web-home, web-data. No other app resources changed. Fix the reported error, then run \`lando ${verb}\`.`,
  ]);
});

test.each([
  {
    outcome: "names each volume once when a later step fails",
    options: { stepEnds: { step: 2, by: "failure" } },
    changes: "Volumes created by event steps: web-home, web-data. No other app resources changed.",
  },
  {
    outcome: "names the volumes when the step is interrupted",
    options: { stepEnds: { step: 1, by: "interrupt" } },
    changes: "Volumes created by event steps: web-home, web-data. No other app resources changed.",
  },
  {
    outcome: "leaves out a volume that already existed",
    options: { existing: ["web-home"], stepEnds: { step: 1, by: "failure" } },
    changes: "Volumes created by event steps: web-data. No other app resources changed.",
  },
  {
    outcome: "says nothing changed when every volume already existed",
    options: { existing: ["web-home", "web-data"], stepEnds: { step: 1, by: "failure" } },
    changes: "No app resources changed.",
  },
  {
    outcome: "leaves out a cache other apps share",
    options: { mountsCache: true, stepEnds: { step: 1, by: "failure" } },
    changes: "Volumes created by event steps: web-home, web-data. No other app resources changed.",
  },
  {
    outcome: "names a volume whose creation it could not record",
    options: { unverifiable: true },
    changes: "Volumes created by event steps: web-home. No other app resources changed.",
  },
] as const)("a failed start $outcome", async ({ options, changes }) => {
  const { result, notices } = await run(
    (target) => startApp({}, target),
    { "pre-start": [step, step] },
    options,
  );

  expect(Result.isFailure(result)).toBe(true);
  expect(notices).toEqual([expect.stringContaining(`Start did not complete. ${changes}`)]);
});

test.each(["start", "restart", "rebuild"] as const)(
  "a %s that fails after its steps names their volumes beside what it left in place",
  async (verb) => {
    const operation = operations[verb];
    if (operation === undefined) throw new Error(`No operation ${verb}.`);
    const { notices } = await run(operation, { "pre-start": [step] }, { verb, applyFails: true });

    expect(notices).toEqual([expect.stringContaining("Resources were left in place.")]);
    expect(notices[0]).toContain(" Volumes created by event steps: web-home, web-data. ");
  },
);

test.each([
  {
    change: "replaced a step's volume",
    events: { "pre-start": [step] },
    beforeApply: ({ put }: ReturnType<typeof engine>) => void put("web-data"),
    message: "Volume web-data was removed and created again while this command was running.",
  },
  {
    change: "removed a step's volume",
    events: { "pre-start": [step] },
    beforeApply: ({ volumes }: ReturnType<typeof engine>) => void volumes.delete("web-data"),
    message: "Volume web-data was removed while this command was running.",
  },
  {
    change: "created a volume no step made",
    events: {},
    beforeApply: ({ put }: ReturnType<typeof engine>) => void put("web-data"),
    message:
      "Volume web-data did not exist when this command started, and something else created it before Lando could.",
  },
])("start still refuses when something else $change", async ({ events, beforeApply, message }) => {
  const { result, applied } = await run((target) => startApp({}, target), events, { beforeApply });

  if (Result.isSuccess(result)) throw new Error("expected the start to refuse the changed volume");
  expect(applied).toEqual([]);
  expect(result.failure).toBeInstanceOf(VolumeOperationError);
  expect(result.failure).toMatchObject({ message, store: "web-data" });
  expect(JSON.stringify(result.failure)).not.toContain("concurrent");
});
