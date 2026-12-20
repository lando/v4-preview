import { expect, test } from "bun:test";
import { EventService, type LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import { observeTemplateAcquire } from "../../src/cli/templates/lifecycle";
import { makeTestEventService } from "../../src/testing/test-runtime-events";

test("failed acquisition settles without exposing source details", async () => {
  const events: LandoEvent[] = [];
  const result = await Effect.runPromise(
    observeTemplateAcquire("index", Effect.fail("private fixture detail")).pipe(
      Effect.flip,
      Effect.provideService(EventService, makeTestEventService(events)),
    ),
  );
  expect(result).toBe("private fixture detail");
  expect(events.map(({ timestamp: _timestamp, ...event }) => event)).toEqual([
    { _tag: "pre-template-acquire", scope: "template", sourceKind: "index" },
    { _tag: "post-template-acquire", scope: "template", sourceKind: "index", outcome: "failure" },
  ]);
});
