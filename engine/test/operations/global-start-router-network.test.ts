import { expect, test } from "bun:test";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Effect } from "effect";

import { globalStart } from "../../src/operations/global-lifecycle.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

test.each([
  { selected: undefined, reconciles: true },
  { selected: ["mailpit"], reconciles: false },
])(
  "a global start that starts the router brings its app-network membership up to date ($selected)",
  async ({ selected, reconciles }) => {
    // Given the router and another global service
    const calls: string[] = [];
    const harness = makeHarness({ globalServiceIds: [TestRouterService.id, "mailpit"] });

    // When global start runs for every service, or only for the other one
    await Effect.runPromise(
      globalStart(selected === undefined ? {} : { services: selected }).pipe(
        Effect.provideService(RouterService, {
          ...TestRouterService,
          reconcileAppNetworks: Effect.sync(() => {
            calls.push("reconcile");
            return { failed: [] };
          }),
        }),
        Effect.provide(harness.layer),
      ),
    );

    // Then only a start that applied the router reconciles its app networks
    expect(calls).toEqual(reconciles ? ["reconcile"] : []);
  },
);
