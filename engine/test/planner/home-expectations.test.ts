import { expect, test } from "bun:test";
import { ConfigTranslateSourceId, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { assessTranslateExpectations } from "../../src/planner/home-expectations.ts";

test("reports an unavailable catalog instead of loading bundled plugins when no registry is supplied", async () => {
  // Given a home expectation and no plugin registry in context
  const expectation = {
    _tag: "PersistedHome" as const,
    sourceId: ConfigTranslateSourceId.make(".lando.yml"),
    keyPath: ["services", "web"],
    service: ServiceName.make("web"),
  };
  // When
  const diagnostics = await Effect.runPromise(
    assessTranslateExpectations([expectation], { services: { web: { type: "node:22" } } }),
  );
  // Then
  expect(diagnostics).toMatchObject([
    { kind: "needs-review", sourceId: ".lando.yml", keyPath: ["services", "web"] },
  ]);
});
