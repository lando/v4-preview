import { expect, test } from "bun:test";
import { join } from "node:path";
import { sqliteHelperImage } from "@lando/container-runtime/data-plane";
import { seedBarrierFor } from "@lando/container-runtime/seed-volume-preparation";
import { layer as moverLayer } from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type AppPlan, PortablePath } from "@lando/sdk/schema";
import { ServiceReadiness, StateStore, UserAppResolver } from "@lando/sdk/services";
import { makeServicePlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Cause, Effect, Exit, Layer, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import {
  createAppCheckpoint,
  listAppCheckpoints,
  restoreAppCheckpoint,
} from "../../src/operations/app-checkpoint.ts";
import { startSeededWorktree } from "../../src/operations/checkpoint-seed.ts";
import { readProvision } from "../../src/operations/worktree-provision.ts";
import { pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import {
  EventCommandExecutor,
  type EventCommandExecutorInput,
} from "../../src/services/event-command-executor.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { makeHarness, web } from "./start-progress-topology-support.ts";
import { provisionVolumes } from "./worktree-provision-volumes.ts";

const sqlitePlan = (plan: AppPlan): AppPlan => ({
  ...plan,
  stores: [],
  services: {
    [web.name]: makeServicePlanFixture({
      name: web.name,
      provider: plan.provider,
      user: "0:0",
      sqlite: { path: "shop.sqlite" },
      mounts: [
        {
          type: "bind",
          role: "app",
          realization: "passthrough",
          source: plan.root,
          target: PortablePath.make(plan.root),
          readOnly: false,
        },
      ],
    }),
  },
});

const fixture = (layout: "volume" | "sqlite") => {
  const volumes = provisionVolumes();
  const { operations, harness } = volumes;
  const sqlite = layout === "sqlite";
  const source = sqlite ? sqlitePlan(volumes.source) : volumes.source;
  const target = sqlite
    ? withAuthoredProjectEvents(sqlitePlan(volumes.target), {
        "post-start": [{ lando: "app:checkpoint:create" }],
      })
    : withAuthoredProjectEvents(volumes.target, {
        "pre-start": [{ lando: "app:checkpoint:create" }],
        "post-start": [
          { lando: "app:checkpoint:create", flags: { label: "startup" } },
          { lando: "app:checkpoint:restore", args: { reference: "startup" }, flags: { yes: true } },
        ],
      });
  const applied = [source];
  const runtime = makeTestRuntimeProvider();
  let running = false;
  const { baseLayer, userDataRoot } = makeHarness({
    ...harness,
    plannedApp: target,
    appliedFileSyncState: "ordinary",
    appliedPlans: applied,
    resolveAppliedPlan: (root) => Effect.sync(() => applied.find((plan) => plan.root === root)),
    inspect: (input) =>
      input.app === source.id && !sqlite
        ? harness.inspect(input)
        : Effect.succeed({
            app: input.app,
            service: input.service,
            providerId: target.provider,
            status: running ? "running" : "exited",
            containerId: "target",
            imageIdentity: "image",
            appRoot: input.app === source.id ? source.root : target.root,
            publications: { status: "unknown" },
          }),
    providerOverrides: {
      ...harness.providerOverrides,
      run: ({ image, command, binds }) =>
        Effect.sync(() => {
          if (!sqlite || image !== sqliteHelperImage.ref) throw new Error("Unexpected helper.");
          // Host SQLite may predate -ifexists. Map the helper's private staging paths onto disk.
          const argv = command
            .filter((arg) => arg !== "-ifexists")
            .map((arg) =>
              (binds ?? []).reduce((text, bind) => text.replaceAll(bind.target, bind.source), arg),
            );
          const { exitCode, stdout, stderr } = Bun.spawnSync(argv, { cwd: target.root });
          if (exitCode === null) throw new Error("SQLite helper interrupted.");
          return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
        }),
      exportVolume: () => Stream.make(new Uint8Array(1024)),
      importVolume: (spec) =>
        runtime.importVolume(spec).pipe(Effect.tap(() => Effect.sync(() => operations.push("import")))),
      suspend: () =>
        Effect.sync(() => {
          running = false;
        }),
      resume: () =>
        Effect.sync(() => {
          running = true;
        }),
    },
    apply: (actual, options) =>
      Effect.gen(function* () {
        const barrier = yield* seedBarrierFor(actual, actual.provider);
        if (barrier !== undefined) {
          if (sqlite) yield* barrier.seed([]);
          else {
            const destination = volumes.createDestination();
            yield* options.onVolumeCreated?.(destination) ?? Effect.void;
            const receipt = yield* volumeInitialization(store, destination).pipe(Effect.orDie);
            yield* receipt.skipRoot.pipe(Effect.orDie);
            yield* barrier.seed([destination]);
          }
          applied.push(actual);
        } else {
          const first = !operations.includes("start");
          operations.push("start");
          if (first && !sqlite)
            return yield* new ProviderUnavailableError({
              providerId: actual.provider,
              operation: "start",
              message: "Failed first start.",
              remediation: "Try again.",
            });
          running = true;
        }
        return { changed: true };
      }),
  });
  const store = makeStateStore({
    roots: makeLandoPaths({ userDataRoot }).roots,
    privateFileAccess: ownerOnlyFileAccess,
  });
  const layer = moverLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        baseLayer,
        ProcessRunner.layer,
        Layer.succeed(StateStore, store),
        Layer.succeed(ServiceReadiness, { wait: () => Effect.void }),
        Layer.succeed(UserAppResolver, {
          current: Effect.die("The applied plan is available."),
          load: () => Effect.die("The applied plan is available."),
        }),
      ),
    ),
  );
  const request = "a".repeat(64);
  const invoke = Effect.fnUntraced(function* ({ command, flags, args }: EventCommandExecutorInput) {
    if (command === "app:checkpoint:create")
      yield* createAppCheckpoint(typeof flags.label === "string" ? { label: flags.label } : {});
    else if (command === "app:checkpoint:restore" && typeof args.reference === "string" && flags.yes === true)
      yield* restoreAppCheckpoint({ reference: args.reference });
    else return yield* Effect.die("Unexpected checkpoint event");
    if (sqlite) return yield* Effect.interrupt;
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const create = Effect.gen(function* () {
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof invoke>>>();
    const checkpoint = sqlite ? yield* withResolvedCwd(source.root, createAppCheckpoint()) : undefined;
    yield* startSeededWorktree({
      ...(yield* pinWorktreeTarget(source.root, target.root)),
      name: target.name,
      start: true,
      source: seedBinding(source),
      ...(checkpoint === undefined ? {} : { fromCheckpoint: checkpoint.id }),
      request,
      verifyRequest: Effect.succeed(request),
      pending: yield* readProvision(target.root),
    }).pipe(
      Effect.provideService(EventCommandExecutor, {
        run: (input) => withResolvedCwd(input.cwd, invoke(input).pipe(Effect.provide(context))),
      }),
    );
  }).pipe(Effect.provide(layer));
  return {
    create,
    source,
    target,
    operations,
    external: withResolvedCwd(target.root, createAppCheckpoint()).pipe(Effect.provide(layer)),
    list: withResolvedCwd(target.root, listAppCheckpoints()).pipe(Effect.provide(layer)),
    pending: readProvision(target.root).pipe(Effect.provide(layer)),
  };
};

test("seeded startup runs checkpoint events on first launch and exact retry without recopying", async () => {
  const app = fixture("volume");
  const first = await Effect.runPromise(Effect.flip(app.create));
  expect(await Effect.runPromise(Effect.flip(app.external))).toMatchObject({
    reason: "unfinished-worktree-seed",
  });
  const retry = await Effect.runPromise(Effect.result(app.create));
  expect(first).toMatchObject({ cause: { operation: "start" } });
  expect(retry).toMatchObject({ _tag: "Success" });
  expect(app.operations).toEqual(["import", "start", "start", "import"]);
  expect((await Effect.runPromise(app.list)).checkpoints.map((cp) => cp.recoveryReason).sort()).toEqual([
    "manual",
    "manual",
    "manual",
    "pre-restore",
  ]);
  expect(await Effect.runPromise(app.pending)).toBeNull();
}, 30_000);

test.skipIf(process.platform !== "linux" || Bun.which("sqlite3") === null)(
  "a bind-backed SQLite seed permits a checkpoint only inside the original final startup",
  async () => {
    const app = fixture("sqlite");
    const db = (plan: AppPlan) => join(plan.root, "shop.sqlite");
    expect(
      Bun.spawnSync(["sqlite3", db(app.source), "CREATE TABLE products AS SELECT 42 AS id;"]).exitCode,
    ).toBe(0);
    const exit = await Effect.runPromiseExit(app.create);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(
      Bun.spawnSync(["sqlite3", "-readonly", db(app.target), "SELECT id FROM products;"])
        .stdout.toString()
        .trim(),
    ).toBe("42");
    expect((await Effect.runPromise(app.list)).checkpoints.map((cp) => cp.recoveryReason)).toEqual([
      "manual",
    ]);
    expect(await Effect.runPromise(app.pending)).toMatchObject({ phase: "writing" });
    expect(await Effect.runPromise(Effect.flip(app.external))).toMatchObject({
      reason: "unfinished-worktree-seed",
    });
  },
  30_000,
);
