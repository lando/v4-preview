import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { checkOption } from "../../src/recipes/builtin/check-option.ts";
import { bundledRecipe } from "../_support/bundled-recipe.ts";

describe("bundled recipe option check", () => {
  test("a redacted numeric value never echoes in the refusal", async () => {
    const canary = 987654321;
    const producer = bundledRecipe("lamp").producer;
    const redacted = await Effect.runPromise(
      checkOption(producer, "php", canary, "authored", { redactValue: true }),
    );
    expect(redacted).toMatchObject({ accepted: false });
    expect(JSON.stringify(redacted)).not.toContain(String(canary));
    // The same refusal without redaction names the number, proving the
    // canary reached the echoing branch.
    const plain = await Effect.runPromise(checkOption(producer, "php", canary, "authored"));
    expect(JSON.stringify(plain)).toContain(String(canary));
  });
});
