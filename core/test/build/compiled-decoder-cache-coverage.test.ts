import { expect, test } from "bun:test";
import { AppPlanCachePayloadPlan } from "@lando/engine/cache/app-plan";
import { ScratchDesiredPlan } from "@lando/engine/scratch-app/plan";
import { COMPILED_DECODER_ASTS } from "../../src/cli/compiled-decoder-targets.ts";

test("compiled decoder targets cover every plan schema a binary cache decodes", () => {
  // Given the app-plan/global-app-plan cache decodes CurrentExecutableAppPlan and the
  // scratch desired-plan cache decodes AppPlan (§12.5.1).
  const decoded = [AppPlanCachePayloadPlan.ast, ScratchDesiredPlan.ast];

  // Then the installed compiled set carries each of those exact ASTs, so no cache falls
  // back to interpreted decoding when a schema changes.
  for (const ast of decoded) expect(COMPILED_DECODER_ASTS).toContain(ast);
});
