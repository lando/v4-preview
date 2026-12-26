import { expect, test } from "bun:test";
import { isPlainRecord } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";
import type { Lando3Path } from "../src/contract.ts";
import { ANY, convertedPlaces, lando3Sources } from "../src/setting-paths.ts";
import { dispositionInventory } from "./fixtures/disposition-inventory.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

/** Every value of a document that holds no other, by its path. */
const leaves = (value: unknown, path: readonly string[] = []): readonly (readonly [string[], unknown])[] =>
  isPlainRecord(value) && Object.keys(value).length > 0
    ? Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]))
    : [[[...path], value]];

/** What an app converts to, by path. Nothing when conversion refuses it. */
const settingsOf = async (app: unknown): Promise<ReadonlyMap<string, string>> => {
  const result = await Effect.runPromise(
    testTranslator.translate(documentSet([document(".lando.yml", JSON.stringify(app))])).pipe(Effect.result),
  );
  const outputs = Result.isSuccess(result) ? result.success.outputs : [];
  return new Map(
    outputs
      .flatMap(({ fragment }) => leaves(fragment))
      .map(([path, value]) => [JSON.stringify(path), JSON.stringify(value)]),
  );
};

/** The value without what is at a path, and the path's own keys for each `*`. */
const without = (
  value: unknown,
  [key, ...rest]: readonly string[],
): { readonly value: unknown; readonly path: string[] } | undefined => {
  if (!isPlainRecord(value) || key === undefined) return undefined;
  const name = key === "*" ? Object.keys(value)[0] : key;
  if (name === undefined || !Object.hasOwn(value, name)) return undefined;
  if (rest.length === 0) {
    const { [name]: _removed, ...kept } = value;
    return { value: kept, path: [name] };
  }
  const inner = without(value[name], rest);
  return inner && { value: { ...value, [name]: inner.value }, path: [name, ...inner.path] };
};

/** Whether two paths are the same, or one is inside the other. */
const meets = (left: Lando3Path, right: Lando3Path): boolean =>
  left.every((key, index) => index >= right.length || key === ANY || key === right[index]);

/** A service's name is the same in both versions, so it says nothing about where a setting went. */
const settingAndAbove = (path: Lando3Path): readonly Lando3Path[] => {
  const shortest = path[0] === "services" || path[0] === "tooling" ? 3 : 1;
  return path.flatMap((_, index) =>
    path.length - index < shortest ? [] : [path.slice(0, path.length - index)],
  );
};

/** `api: 4` picks another service type, and `primary` puts the service's name at the top. */
const CHOICES = ["services.s.api", "services.s.primary"];

test("a converted setting leads back to the Lando 3 one that gave it, and the other way around", async () => {
  // The inventory has a file for every setting Lando 3 reads, and another test keeps it complete.
  const lost = new Set<string>();
  for (const { pattern, golden } of dispositionInventory)
    for (const { yaml } of golden) {
      const app = { name: "app", ...(Bun.YAML.parse(yaml) as object) };
      const removed = without(app, pattern);
      // A recipe's config is read as the settings of its services.
      if (removed === undefined || pattern[0] === "config" || pattern[0] === "recipe") continue;
      const { path: source } = removed;
      if (source.length === 1 && ["services", "tooling"].includes(source[0] ?? "")) continue;
      const [full, bare] = [await settingsOf(app), await settingsOf(removed.value)];
      const changed = [...full]
        .filter(([key, value]) => bare.get(key) !== value)
        .map(([key]): string[] => JSON.parse(key));
      if (changed.length === 0 || CHOICES.includes(source.join("."))) continue;
      const leadsBack = changed.some((path) =>
        settingAndAbove(path).some((place) => lando3Sources(place).some((found) => meets(found, source))),
      );
      const leadsThere = changed.some((path) =>
        settingAndAbove(source).some((place) =>
          [{ path: place }, ...convertedPlaces(place)].some((found) => meets(found.path, path)),
        ),
      );
      if (!leadsBack || !leadsThere)
        lost.add(`${source.join(".")} and ${changed.map((path) => path.join(".")).join(", ")}`);
    }
  expect([...lost]).toEqual([]);
});

test("a step that runs with the app mounted leads back to a run hook before a build hook", () => {
  const hooks = lando3Sources(["services", "web", "build", "app"]).map((path) => String(path.at(-1)));
  const firstBuild = hooks.findIndex((hook) => hook.startsWith("build_"));
  for (const run of ["run", "run_as_root"]) {
    expect(hooks).toContain(run);
    expect(hooks.indexOf(run)).toBeLessThan(firstBuild);
  }
});

test("only the PORT variable of an environment becomes the port", () => {
  const portOf = (...environment: (string | number)[]) =>
    convertedPlaces(["services", "web", ...environment]).filter(({ path }) => path[2] === "port");
  expect(portOf("environment", "PORT")).not.toEqual([]);
  expect(portOf("environment", 0)).not.toEqual([]);
  expect(portOf("overrides", "environment", "PORT")).not.toEqual([]);
  expect(portOf("environment", "DEBUG")).toEqual([]);
  expect(portOf("overrides", "environment", "DEBUG")).toEqual([]);
});
