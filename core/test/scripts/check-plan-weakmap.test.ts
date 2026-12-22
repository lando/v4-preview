import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runRuleSet } from "../../../scripts/boundary/engine.ts";
import { planWeakmapRule } from "../../../scripts/boundary/rules/plan-weakmap.ts";

/** Fixture files; a line ending in `// refused` is one the rule must report, every other line passes. */
const fixtures = {
  "engine/src/plans.ts": `import type { AnyAppPlan, AppPlan, AppPlanBase } from "@lando/sdk/schema";
const byPlan = new WeakMap<AppPlan, string>(); // refused
const byBase: WeakSet<AppPlanBase> = new WeakSet(); // refused
const byAny: WeakMap<Readonly<AnyAppPlan>, string> = new WeakMap(); // refused
const byMetadata = new WeakMap<AppPlanBase["metadata"], string>();
const byObject = new WeakMap<object, string>();
const byService = new WeakMap<AppPlan["services"], string>();
export { byAny, byBase, byMetadata, byObject, byPlan, byService };
`,
} as const;

const refusedLines = (): ReadonlyArray<string> =>
  Object.entries(fixtures).flatMap(([file, text]) =>
    text.split("\n").flatMap((line, index) => (line.endsWith("// refused") ? [`${file}:${index + 1}`] : [])),
  );

describe("plan-weakmap boundary rule", () => {
  test("refuses weak collections keyed by a whole plan only", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-plan-weakmap-"));
    try {
      for (const [file, text] of Object.entries(fixtures)) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), text);
      }

      const result = (await runRuleSet([planWeakmapRule], root)).get(planWeakmapRule.id);

      expect(result?.violations.map((violation) => `${violation.file}:${violation.line}`).sort()).toEqual(
        refusedLines().toSorted(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
