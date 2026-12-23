import { expect, test } from "bun:test";
import { mergeLandofiles, override, reset, splitLayerConfig } from "@lando/sdk/landofile";

const earlier = [
  {
    services: { web: { environment: { A: "one", B: "one" }, depends_on: ["db"] } },
    tooling: { lint: { cmd: "lint", flags: { fix: { boolean: true } } } },
  },
  { services: { web: { environment: { B: "two" }, routes: ["two.test"] }, cache: { type: "redis:7" } } },
];
const subsets = [[], [0], [1], [0, 1]].map((indices) =>
  earlier.filter((_, index) => indices.includes(index)),
);

test.each([
  ["disjoint settings", { services: { web: { environment: { C: "mine" } }, mail: { type: "mailpit" } } }],
  ["a colliding value", { services: { web: { environment: { B: "mine", C: "mine" } } } }],
  ["a list an earlier config also sets", { services: { web: { depends_on: ["cache"], webroot: "web" } } }],
  ["ordered task inputs", { tooling: { lint: { description: "Mine", flags: { all: { boolean: true } } } } }],
  ["a removal", { services: { cache: reset(), web: { environment: { C: "mine" } } } }],
  ["a whole replacement", { services: { web: override({ type: "node:24" }) } }],
])("moving %s below the earlier configs changes no combination of them", (_name, config) => {
  const [moved, kept] = splitLayerConfig(config, earlier);
  for (const selected of subsets)
    expect(mergeLandofiles([moved, ...selected, kept])).toEqual(mergeLandofiles([...selected, config]));
});

test("only the colliding settings stay above", () => {
  const [moved, kept] = splitLayerConfig(
    { services: { web: { environment: { B: "mine", C: "mine" } } } },
    earlier,
  );
  expect(moved).toEqual({ services: { web: { environment: { C: "mine" } } } });
  expect(kept).toEqual({ services: { web: { environment: { B: "mine" } } } });
});
