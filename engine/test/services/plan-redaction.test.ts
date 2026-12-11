import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { registerPlanRedaction } from "../../src/services/plan-redaction.ts";

test.each([
  [{ DB_PASSWORD: "wordpress" }, "[redacted] wordpress-seo override-tail", []],
  [{ OTHER_PASSWORD: "wordpress" }, "[redacted] wordpress-seo override-tail", []],
  [{ DB_PASSWORD: "override" }, "[redacted] wordpress-seo [redacted]-tail", ["override"]],
] as const)("registers lowered env %j without flattening plan tokens", async (env, expected, substring) => {
  const plan = makeAppPlanFixture({
    id: AppId.make("tier-plan"),
    name: "tier-plan",
    slug: "tier-plan",
    root: AbsolutePath.make("/tmp/tier-plan"),
    services: {},
    extensions: {
      "@lando/core/effective-tooling": { tasks: { run: { env: { DB_PASSWORD: "wordpress" } } } },
    },
    committedLiteralDigests: [sha256Hex("wordpress")],
  });
  const redaction = makeRedactionService();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const values = yield* registerPlanRedaction(plan, [env]);
      const redactor = yield* redaction.forProfile("secrets");
      return {
        substring: values.substring,
        text: redactor.redactString("wordpress wordpress-seo override-tail"),
      };
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(result).toEqual({ substring: [...substring], text: expected });
});
