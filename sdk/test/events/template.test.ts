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

test("the public SDK validates run events and requires a terminal outcome", () => {
  const start = {
    _tag: "pre-template-run",
    scope: "template",
    sourceKind: "local",
    timestamp: DateTime.makeUnsafe("2026-07-06T00:00:00.000Z"),
  };
  const end = { ...start, _tag: "post-template-run" };
  for (const schema of [TemplateEvent, LandoEvent]) {
    const accepts = Schema.is(schema);
    expect(accepts(start)).toBe(true);
    expect(accepts(end)).toBe(false);
    for (const outcome of ["success", "failure", "interrupted"]) {
      expect(accepts({ ...end, outcome })).toBe(true);
    }
  }
});
