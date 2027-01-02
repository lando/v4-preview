import { expect, test } from "bun:test";
import { makeAppliedPlanCache } from "@lando/container-runtime/applied-plan-cache";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { rememberAppliedPlan } from "@lando/container-runtime/provider-assembly";
import { type PagePlan, appliedPlanRecord } from "@lando/sdk/schema";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result } from "effect";
import { makePluginStateStore } from "../../src/plugins/context-state.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { appWith, db, makeWorld, web } from "./preview-world-support.ts";

const pages: readonly PagePlan[] = [
  { name: "admin", path: "admin/" },
  { name: "data", service: db.name, path: "" },
];
const before = appWith([web, db]);
const after = appWith([web, db], [], { pages });
const seeds = [
  { service: web, status: "running" },
  { service: db, status: "running" },
] as const;

test.each(["start", "restart", "rebuild"] as const)(
  "%s --dry-run reports the same with and without a pages edit",
  async (operation) => {
    const preview = async (desired: typeof before) =>
      Result.getOrThrow(await makeWorld(desired, { applied: before, seeds }).preview({ operation }));
    expect(await preview(after)).toEqual(await preview(before));
  },
);

test.each([
  ["the whole app", {}],
  ["one service", { services: [web.name] }],
])("a start of %s records edited pages and leaves every container alone", async (_name, request) => {
  const store = makeAppliedPlanStore({ providerId: "lando", layout: "per-app" });
  const state = makePluginStateStore(makeTestStateStore().service, before.root, ownerOnlyFileAccess);
  await Effect.runPromise(store.persistAppliedPlan(state, before));
  const record = Effect.suspend(() => store.loadAppliedPlanStrict(state, before.id));
  expect(await Effect.runPromise(record)).toEqual(appliedPlanRecord(before));
  const cache = makeAppliedPlanCache({
    providerId: before.provider,
    providerName: "lando",
    appliedPlanState: state,
    load: store.loadAppliedPlanStrict,
    persist: store.persistAppliedPlan,
    remove: store.removeAppliedPlan,
  });
  const world = makeWorld(after, {
    applied: before,
    seeds,
    builds: true,
    onApplied: (plan, options) => Effect.runPromise(rememberAppliedPlan(cache, plan, options)),
  });
  const containers = () =>
    [...world.engine.containers.entries.values()].map(({ id, status }) => ({ id, status }));
  const running = containers();
  expect(running).toHaveLength(2);

  const { services } = await world.run({ operation: "start", ...request });

  expect(new Set(Object.values(services ?? {}).map(({ action }) => action))).toEqual(new Set(["kept"]));
  expect(containers()).toEqual(running);
  expect((await Effect.runPromise(record))?.pages).toEqual(pages);
});
