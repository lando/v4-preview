import { expect, test } from "bun:test";
import { LandoEvent, TemplateEvent } from "@lando/sdk/events";
import { DateTime, Schema } from "effect";

test("the public SDK exports the template acquisition event family", () => {
  const event: TemplateEvent = {
    _tag: "post-template-acquire",
    scope: "template",
    sourceKind: "index",
    timestamp: DateTime.makeUnsafe("2026-07-06T00:00:00.000Z"),
    outcome: "success",
  };
  expect(Schema.is(TemplateEvent)(event)).toBe(true);
  expect(Schema.is(LandoEvent)(event)).toBe(true);
});
