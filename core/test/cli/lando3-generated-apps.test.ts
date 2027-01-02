/**
 * Every Lando 3 app that converts gives an app Lando 4 can run, whichever settings and files it has.
 *
 * lando3-app-generator.ts makes the apps and lando3-app-checks.ts holds what must be true of each: it
 * converts or refuses by a key its author wrote, passes lint, comes out the same one file at a time or says
 * what differs, needs no second run, and keeps every comment. Run more apps with
 * `LANDO_GENERATED_APPS=5000 bun test <this file>`, and from another point with LANDO_GENERATED_APPS_FROM.
 */
import { afterAll, expect, test } from "bun:test";
import { checkApp, disposeChecks } from "./lando3-app-checks.ts";
import { RECIPES, appsOfEverything, generateApp, layeredApps } from "./lando3-app-generator.ts";

const COUNT = Number(process.env.LANDO_GENERATED_APPS ?? 240);
const FROM = Number(process.env.LANDO_GENERATED_APPS_FROM ?? 0);
/** About eight apps convert in a second. */
const TIMEOUT = 60_000 + COUNT * 500;

afterAll(disposeChecks);

test.each(RECIPES.filter((recipe) => recipe !== "mean"))(
  "a %s app keeps every setting and comment, wherever its files have them",
  async (recipe) => {
    const problems: unknown[] = [];
    for (const [where, app] of appsOfEverything(recipe)) {
      const result = await checkApp(app);
      // Drupal 8 needs a PHP version of its own, and here only one person's local file has it.
      const converts = recipe !== "drupal8" || where !== "above the recipe";
      expect({ where, converts: result.converts }).toEqual({ where, converts });
      problems.push(...result.problems.map((problem) => ({ where, problem })));
    }
    expect(problems).toEqual([]);
  },
  60_000,
);

test(
  "random apps convert to what Lando 4 runs, or are refused for something they say",
  async () => {
    /** The seeds of the apps with each problem, with the names in it left out. */
    const problems = new Map<string, { readonly seeds: number[]; readonly example: string }>();
    let converted = 0;
    for (let seed = FROM; seed < FROM + COUNT; seed += 1) {
      const result = await checkApp(generateApp(seed));
      if (result.converts) converted += 1;
      for (const example of result.problems) {
        const cause = example.replaceAll(/"[^"]*"|\d+/gu, "_").slice(0, 100);
        const known = problems.get(cause) ?? { seeds: [], example };
        if (known.seeds.at(-1) !== seed) known.seeds.push(seed);
        problems.set(cause, known);
      }
    }
    expect([...problems.values()].toSorted((left, right) => right.seeds.length - left.seeds.length)).toEqual(
      [],
    );
    // A refusal needs a reason, and few of these apps have one.
    expect(converted).toBeGreaterThan(COUNT * 0.85);
  },
  TIMEOUT,
);

test.each(layeredApps)(
  "converting %s in layers matches or explains the difference",
  async (_, app) => {
    expect(await checkApp(app)).toEqual({ converts: true, problems: [] });
  },
  30_000,
);
