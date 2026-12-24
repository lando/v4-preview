import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AppId, ProviderId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { makeWindowsPublishedLifecycle } from "../src/windows-published-lifecycle.ts";

const plan = makeAppPlanFixture({ id: AppId.make("shop"), name: "shop", slug: "shop" });

const lifecycle = (read: () => Effect.Effect<string, ProviderUnavailableError>) => {
  const unused = Effect.die("unused");
  const { physicalNetworkPlan } = makeWindowsPublishedLifecycle({
    providerId: ProviderId.make("lando"),
    platform: "win32",
    shouldManageRuntime: true,
    ctx: { providerId: "lando" },
    machineRunner: {
      inspect: unused,
      createdAt: Effect.suspend(read),
      create: unused,
      start: unused,
      stop: unused,
      upgrade: unused,
      teardown: unused,
    },
  });
  return physicalNetworkPlan(plan).pipe(Effect.map(({ networking }) => networking?.perAppBridge?.name));
};

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

test("plans mapped together read the machine's creation time once", async () => {
  let reads = 0;
  const network = lifecycle(() => Effect.sync(() => `created-${++reads}`));
  const names = await run(Effect.all(Array(20).fill(network), { concurrency: "unbounded" }));
  expect(new Set(names).size).toBe(1);
  expect(reads).toBe(1);
});

test("a recreated machine gets its own networks", async () => {
  let created = "first";
  const network = lifecycle(() => Effect.sync(() => created));
  const [before, after] = await run(
    Effect.gen(function* () {
      const before = yield* network;
      created = "second";
      yield* TestClock.adjust("15 seconds");
      return [before, yield* network] as const;
    }),
  );
  expect(after).not.toBe(before);
});

test("a failed read is not kept", async () => {
  let reads = 0;
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "createdAt",
    message: "dropped",
    remediation: "retry",
  });
  const network = lifecycle(() => (++reads === 1 ? Effect.fail(failure) : Effect.succeed("created")));
  const [first, second] = await run(Effect.all([Effect.result(network), Effect.result(network)]));
  expect(Result.isFailure(first)).toBe(true);
  expect(Result.isSuccess(second)).toBe(true);
});
