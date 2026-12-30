import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

const services = "  web:\n    type: nginx\n";
const claim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };
const open = (fixture: LocalFixture) => Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces);

test.each(["observed", "unavailable", "timed out"] as const)(
  "three siblings share one %s inventory read; the new workspace gets fresh evidence",
  (scenario) => {
    const reading = Deferred.makeUnsafe<void>();
    let sweeping = false;
    let attempts = 0;
    let cancelled = 0;
    return withLocalFixture(
      {
        services,
        routes: false,
        observeServices: (rows) =>
          Effect.suspend(() => {
            if (!sweeping || ++attempts !== 1) return Effect.succeed(rows);
            if (scenario === "unavailable")
              return Effect.fail(
                new ProviderUnavailableError({
                  providerId: "test",
                  operation: "observe",
                  message: "The runtime did not answer.",
                  remediation: "Check the runtime connection.",
                }),
              );
            if (scenario === "timed out")
              return Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    cancelled += 1;
                  }),
                ),
              );
            return Effect.succeed(rows);
          }),
      },
      async (fixture) => {
        const local = await Effect.runPromise(fixture.provide(open(fixture)));
        for (const name of ["one", "two", "three"]) {
          await Effect.runPromise(fixture.provide(local.create({ name, ...claim })));
        }
        sweeping = true;
        const { receipt } = await Effect.runPromise(
          Effect.gen(function* () {
            const run = fixture.provide(local.create({ name: "last", ...claim }));
            if (scenario !== "timed out") return yield* run;
            const fiber = yield* Effect.forkScoped(run);
            yield* Deferred.await(reading);
            yield* TestClock.adjust("5 seconds");
            return yield* Fiber.join(fiber);
          }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
        );
        expect(receipt.workspace?.state).toBe("running");
        expect(attempts).toBe(3); // One sibling hint, one final observation, one inventory for receipt details.
        expect(cancelled).toBe(scenario === "timed out" ? 1 : 0);
        expect(receipt.warnings?.filter((warning) => warning === "reconcile-failed") ?? []).toEqual(
          scenario === "observed" ? [] : ["reconcile-failed"],
        );
      },
    );
  },
);

test("an unclaimed stopped sibling needs no drain proof in a hint", () => {
  let siblingRoot: string | undefined;
  let inspected = 0;
  return withLocalFixture(
    {
      services,
      routes: false,
      inspectAppliedFileSync: (plan) =>
        Effect.sync(() => {
          if (plan.root === siblingRoot) inspected += 1;
          return { status: "ordinary" };
        }),
    },
    async (fixture) => {
      const local = await Effect.runPromise(fixture.provide(open(fixture)));
      await Effect.runPromise(fixture.provide(local.create({ name: "one", ...claim })));
      const { receipt } = await Effect.runPromise(fixture.provide(local.stop({ workspace: "one" })));
      expect(receipt.workspace?.claim).toBeUndefined();
      siblingRoot = receipt.workspace?.directory;
      if (siblingRoot === undefined) throw new Error("The stopped workspace has no recorded folder.");

      await Effect.runPromise(fixture.provide(local.create({ name: "two", ...claim })));

      expect(inspected).toBe(0);
    },
  );
});

test("a shared stopped hint is checked again under the sibling lock before releasing its claim", () => {
  let observe = (rows: readonly ServiceRuntimeInfo[]) => Effect.succeed(rows);
  return withLocalFixture(
    { services, routes: false, observeServices: (rows) => observe(rows) },
    async (fixture) => {
      const local = await Effect.runPromise(fixture.provide(open(fixture)));
      await Effect.runPromise(fixture.target.setBudget(claim));
      const { receipt } = await Effect.runPromise(fixture.provide(local.create({ name: "one", ...claim })));
      const { scope } = await Effect.runPromise(
        fixture.provide(
          Effect.flatMap(workspaceClient(fixture.projectRoot), (client) => client.lookup("one")),
        ),
      );
      let probes = 0;
      let busy: string | undefined;
      observe = (rows) =>
        Effect.gen(function* () {
          if (++probes === 1) return [];
          if (probes === 2) {
            const use = yield* Effect.result(
              fixture.target.withUse(
                { origin: fixture.origin, scope, workspaceId: receipt.workspaceId, kind: "exec" },
                () => Effect.void,
              ),
            );
            if (use._tag === "Failure" && "reason" in use.failure) busy = use.failure.reason;
          }
          return rows;
        });

      const refusal = await Effect.runPromise(
        Effect.flip(fixture.provide(local.create({ name: "two", ...claim }))),
      );

      expect(refusal).toMatchObject({ reason: "over-budget" });
      expect(probes).toBe(2);
      expect(busy).toBe("busy");
    },
  );
});
