import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  SCRATCH_PLAN_EXTENSION_KEY,
  type UnreadableAppliedState,
} from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Layer, Result, Stream } from "effect";
import { layer as dataMoverLayer } from "../src/service.ts";

const id = AppId.make("scratch-shop-a1b2c3");
const docker = ProviderId.make("docker");
const lando = ProviderId.make("lando");

const planOf = (kind: "user" | "scratch", provider: ProviderId, stores: ReadonlyArray<string>) =>
  makeAppliedAppPlanFixture({
    id,
    name: id,
    slug: id,
    root: AbsolutePath.make(`/${kind}`),
    provider,
    services: {},
    stores: stores.map((name) => ({ name, scope: "app", kind: "data" })),
    extensions: kind === "scratch" ? { [SCRATCH_PLAN_EXTENSION_KEY]: { id } } : {},
  });

/** Exports the `data` volume of the shared data id and reports which provider served it. */
const servedBy = async (input: {
  readonly order: ReadonlyArray<ProviderId>;
  readonly plans: ReadonlyArray<AppliedAppPlan>;
  readonly unreadable?: Readonly<Record<string, ReadonlyArray<UnreadableAppliedState>>>;
}): Promise<unknown> => {
  const dir = await mkdtemp(join(process.cwd(), ".tmp-volume-provider-"));
  const output = join(dir, "output");
  try {
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed(input.order),
      appliedStateInventory: (provider) =>
        Effect.succeed({
          plans: input.plans.filter((plan) => plan.provider === provider),
          unreadable: input.unreadable?.[provider] ?? [],
        }),
      readAppliedPlanStrict: (target) =>
        Effect.succeed(
          input.plans.find(
            (plan) => plan === target || (plan.provider === target.provider && plan.id === id),
          ),
        ),
      select: (target) =>
        Effect.succeed({
          ...TestRuntimeProvider,
          id: typeof target === "object" ? target.provider : "unselected",
          exportVolume: () =>
            Stream.make(
              new TextEncoder().encode(typeof target === "object" ? target.provider : "unselected"),
            ),
        }),
    });
    const result = await Effect.runPromise(
      Effect.flatMap(DataMover, (mover) =>
        mover.transfer({
          from: { _tag: "volume", app: id, store: "data" },
          to: { _tag: "hostPath", path: AbsolutePath.make(output) },
          overwrite: true,
        }),
      ).pipe(
        Effect.scoped,
        Effect.result,
        Effect.provideService(RuntimeProvider, { ...TestRuntimeProvider, id: "stub" }),
        Effect.provide(
          dataMoverLayer.pipe(
            Layer.provide(
              Layer.mergeAll(
                StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer)),
                PrivateFileAccessService.layer,
                RedactionService.layer,
                Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dir })),
                Layer.succeed(RuntimeProviderRegistry, registry),
                Layer.succeed(
                  EventService,
                  EventService.of({
                    publish: () => Effect.void,
                    subscribe: () => Stream.empty,
                    subscribeQueue: Effect.never,
                    waitFor: () => Effect.never,
                    subscribeWithHistory: () => Effect.never,
                    waitForAny: () => Effect.never,
                    query: () => Effect.succeed([]),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    return Result.isSuccess(result)
      ? await readFile(output, "utf8")
      : { tag: result.failure._tag, message: result.failure.message };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const damaged = (appId: AppId, kind?: "user" | "scratch"): UnreadableAppliedState => ({
  appId,
  ...(kind === undefined ? {} : { kind }),
  path: "/state/damaged.json",
  reason: "unreadable",
});
const blocked = { tag: "DataTransferError", message: expect.stringContaining("/state/damaged.json") };
const orders = [
  ["user app's provider first", [docker, lando]],
  ["scratch app's provider first", [lando, docker]],
] as const;

test.each(orders)("the app that plans the volume picks the provider: %s", async (_label, order) => {
  const plans = [planOf("user", docker, []), planOf("scratch", lando, ["data"])];
  expect(await servedBy({ order, plans })).toBe("lando");
});

test.each(orders)("an unplanned volume falls back to the first matching app: %s", async (_label, order) => {
  const plans = [planOf("user", docker, []), planOf("scratch", lando, ["other"])];
  expect(await servedBy({ order, plans })).toBe(order[0]);
});

test.each(orders)("a damaged record that could hold the volume blocks: %s", async (_label, order) => {
  for (const entry of [damaged(id), damaged(id, "scratch")])
    for (const stores of [[], ["data"]])
      expect(
        await servedBy({ order, plans: [planOf("user", docker, stores)], unreadable: { lando: [entry] } }),
      ).toEqual(blocked);
});

test("an unrelated damaged record blocks only while no app plans the volume", async () => {
  const unreadable = { lando: [damaged(AppId.make("other"), "user")] };
  const order = [lando, docker];
  expect(await servedBy({ order, plans: [planOf("user", docker, ["data"])], unreadable })).toBe("docker");
  expect(await servedBy({ order, plans: [planOf("user", docker, [])], unreadable })).toEqual(blocked);
});
