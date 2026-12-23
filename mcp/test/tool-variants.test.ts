import { expect, test } from "bun:test";
import type { McpCommandEntry } from "@lando/mcp/registry";
import { Effect, Schema } from "effect";

import { makeToolVariant, unionTool } from "../src/tool-variants.ts";

const entry = (destructive?: "always"): McpCommandEntry => ({
  kind: "command",
  spec: {
    id: "fixture:reset",
    summary: "Reset the fixture.",
    ...(destructive === undefined ? {} : { destructive }),
    resultSchema: Schema.Struct({ ok: Schema.Boolean }),
    run: () => Effect.succeed({ ok: true }),
  },
});

test("single-variant tool carries the declared destructive hint", () => {
  const destructive = unionTool("fixture:reset", [makeToolVariant(entry("always"), undefined)]);
  expect(destructive.tool.annotations?.destructiveHint).toBe(true);
  const benign = unionTool("fixture:reset", [makeToolVariant(entry(), undefined)]);
  expect(benign.tool.annotations?.destructiveHint).toBe(false);
});

test("variants differing only in destructiveness do not dedupe", () => {
  const benign = makeToolVariant(entry(), "app-a");
  const destructive = makeToolVariant(entry("always"), "app-b");
  expect(benign.signature).not.toBe(destructive.signature);
  const union = unionTool("fixture:reset", [benign, destructive]);
  expect(union.signatures.size).toBe(2);
  expect(union.tool.annotations?.destructiveHint).toBe(true);
  expect(union.tool.description).toContain("Destructive in at least one variant.");
});
