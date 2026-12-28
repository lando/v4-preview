import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as Schema from "effect/Schema";

const repoRoot = resolve(import.meta.dirname, "../../..");

const CustomManager = Schema.Struct({
  description: Schema.String,
  depNameTemplate: Schema.optionalKey(Schema.String),
  managerFilePatterns: Schema.Array(Schema.String),
  matchStrings: Schema.Array(Schema.String),
  matchStringsStrategy: Schema.optionalKey(Schema.Literals(["any", "recursive"])),
});
const RenovateConfig = Schema.Struct({
  constraints: Schema.Struct({ bun: Schema.String }),
  customManagers: Schema.Array(CustomManager),
});
const readConfig = async () =>
  Schema.decodeUnknownSync(RenovateConfig)(await Bun.file(resolve(repoRoot, ".github/renovate.json")).json());

/** Each recursive pattern searches the previous pattern's matches, as Renovate's regex manager does. */
const pinnedValues = ({ matchStrings, matchStringsStrategy }: typeof CustomManager.Type, text: string) => {
  const search = (texts: readonly string[], pattern: string) =>
    texts.flatMap((part) => [...part.matchAll(new RegExp(pattern, "g"))]);
  const matches =
    matchStringsStrategy === "recursive"
      ? search(
          matchStrings
            .slice(0, -1)
            .reduce<readonly string[]>(
              (texts, pattern) => search(texts, pattern).map(([match]) => match),
              [text],
            ),
          matchStrings.at(-1) ?? "",
        )
      : matchStrings.flatMap((pattern) => search([text], pattern));
  return matches.flatMap(({ groups }) => groups?.currentValue ?? []);
};

test("Renovate updates bun.lock with the Bun in .bun-version and can move that constraint with it", async () => {
  const [configText, bunVersion] = await Promise.all([
    Bun.file(resolve(repoRoot, ".github/renovate.json")).text(),
    Bun.file(resolve(repoRoot, ".bun-version")).text(),
  ]);
  const config = Schema.decodeUnknownSync(RenovateConfig)(JSON.parse(configText));
  const bunManager = config.customManagers.find((manager) => manager.depNameTemplate === "bun");

  expect(config.constraints.bun).toBe(bunVersion.trim());
  expect(
    bunManager?.matchStrings.map((pattern) => new RegExp(pattern).exec(configText)?.groups?.currentValue),
  ).toEqual([bunVersion.trim()]);
});

test("every custom Renovate manager still finds a pin in the files it watches", async () => {
  const { customManagers } = await readConfig();
  const files = (await Bun.$`git ls-files`.cwd(repoRoot).quiet().text()).split("\n");
  const idle: string[] = [];
  for (const manager of customManagers) {
    const patterns = manager.managerFilePatterns.map((pattern) => new RegExp(pattern.slice(1, -1), "u"));
    const watched = files.filter((file) => patterns.some((pattern) => pattern.test(file)));
    const texts = await Promise.all(watched.map((file) => Bun.file(resolve(repoRoot, file)).text()));
    if (!texts.some((text) => pinnedValues(manager, text).length > 0)) idle.push(manager.description);
  }

  expect(idle).toEqual([]);
});
