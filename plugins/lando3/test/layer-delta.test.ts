import { describe, expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles, override, reset } from "@lando/sdk/landofile";
import { ConfigTranslateSourceId, type LandofileLayer } from "@lando/sdk/schema";
import { type DesiredPrefix, planLayerDeltas } from "../src/layer-delta.ts";

const prefix = (layer: LandofileLayer, desired: Readonly<Record<string, unknown>>): DesiredPrefix => ({
  layer,
  desired,
  sourceIds: [ConfigTranslateSourceId.make(layer)],
});
const check = (prefixes: readonly DesiredPrefix[]) => {
  const result = planLayerDeltas(prefixes);
  expect(mergeLandofiles(result.emitted.map(({ fragment }) => fragment))).toEqual(
    prefixes.at(-1)?.desired ?? {},
  );
  return result;
};
const endpoints = (items: readonly unknown[]) => ({ services: { web: { endpoints: items } } });
const routes = (items: readonly unknown[]) => ({ services: { web: { routes: items } } });
const sorted = (value: unknown): void => {
  if (Array.isArray(value)) value.forEach(sorted);
  else if (isPlainRecord(value)) {
    expect(Object.keys(value)).toEqual(Object.keys(value).sort());
    Object.values(value).forEach(sorted);
  }
};

describe("layer deltas", () => {
  test("keeps unrelated both route additions authored during delta replay", () => {
    // Given a recipe-shaped both route and a new both route in the desired prefix.
    const inherited = { hostname: "{{ app.name }}.{{ router.defaultDomain }}", scheme: "both" };
    const added = { hostname: "extra.test", scheme: "both" };
    // When the translator computes the minimal higher-layer fragment.
    const result = check([prefix("dist", routes([inherited])), prefix("local", routes([inherited, added]))]);
    // Then the new route stays authored and the inherited route is not rewritten.
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([routes([inherited]), routes([added])]);
  });
  test("route-spelling additions and event replacements replay without relocation", () => {
    const base = {
      ...routes(["a.test", "b.test"]),
      events: {
        "post-start": [
          { service: "web", cmd: "old" },
          { service: "db", cmd: "seed" },
        ],
      },
    };
    const desired = {
      ...routes(["a.test", "b.test", { hostname: "a.test", pathPrefix: "/api" }]),
      events: { "post-start": [{ service: "web", cmd: "local" }] },
    };
    const result = check([prefix("dist", base), prefix("local", desired)]);
    expect(result.emitted[1]?.fragment).toEqual({
      ...routes([{ hostname: "a.test", pathPrefix: "/api" }]),
      events: desired.events,
    });
  });
  test("a route removal overrides the collection identified by its opaque route keys", () => {
    const result = check([prefix("dist", routes(["a.test", "b.test"])), prefix("local", routes(["b.test"]))]);
    expect(result.emitted[1]?.fragment).toEqual({ services: { web: { routes: override(["b.test"]) } } });
  });
  test("emits complete tooling cmds in the higher layer without relocation", () => {
    // Given an inherited list and a local list with one changed and one unchanged step.
    const base = {
      tooling: {
        test: {
          cmds: [
            { service: "a", cmd: "old-a" },
            { service: "b", cmd: "b" },
          ],
        },
      },
    };
    const local = {
      tooling: {
        test: {
          cmds: [
            { service: "a", cmd: "new-a" },
            { service: "b", cmd: "b" },
          ],
        },
      },
    };
    // When translation plans replayable layer deltas.
    const result = check([prefix("dist", base), prefix("local", local)]);
    // Then the local list is emitted whole, including the unchanged step.
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([base, local]);
  });

  test("replaces tooling cmds across layers without relocating the inherited list", () => {
    // Given an inherited list that the local layer shortens.
    const base = {
      tooling: {
        test: {
          cmds: [
            { service: "a", cmd: "old-a" },
            { service: "b", cmd: "b" },
          ],
        },
      },
    };
    const local = { tooling: { test: { cmds: [{ service: "a", cmd: "new-a" }] } } };
    // When translation plans replayable layer deltas.
    const result = check([prefix("dist", base), prefix("local", local)]);
    // Then both effective prefixes are preserved without relocation.
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([base, local]);
  });

  test("dist-redis/local-false preserves php in dist", () => {
    const result = check([
      prefix("dist", { services: { redis: { type: "redis" }, php: { type: "php:8.3" } } }),
      prefix("local", { services: { php: { type: "php:8.3" } } }),
    ]);
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([
      { services: { php: { type: "php:8.3" }, redis: { type: "redis" } } },
      { services: { redis: reset() } },
    ]);
  });
  test("nested removal resets only the removed config key", () => {
    const result = check([
      prefix("dist", { services: { php: { type: "php:8.3", config: { a: "1", b: "2" } } } }),
      prefix("local", { services: { php: { type: "php:8.3", config: { a: "1" } } } }),
    ]);
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([
      { services: { php: { type: "php:8.3", config: { a: "1", b: "2" } } } },
      { services: { php: { config: { b: reset() } } } },
    ]);
  });
  test("a removed service retains earlier depends_on prefixes and overrides the later list", () => {
    const result = check([
      prefix("dist", {
        services: {
          appserver: { depends_on: ["database", "cache"], type: "php:8.3" },
          cache: { type: "redis" },
          database: { type: "mariadb" },
        },
      }),
      prefix("local", {
        services: {
          appserver: { depends_on: ["database"], type: "php:8.3" },
          database: { type: "mariadb" },
        },
      }),
    ]);
    const dist = result.emitted[0]?.fragment;
    const depends_on =
      isPlainRecord(dist) && isPlainRecord(dist.services) && isPlainRecord(dist.services.appserver)
        ? dist.services.appserver.depends_on
        : undefined;
    expect(depends_on).toEqual(["database", "cache"]);
    expect(result.emitted[1]?.fragment).toMatchObject({
      services: { appserver: { depends_on: override(["database"]) }, cache: reset() },
    });
    expect(dist).toHaveProperty("services.cache");
  });

  test("scalar array shrink is representable", () => {
    const result = check([prefix("dist", { items: ["a", "b"] }), prefix("local", { items: ["a"] })]);
    expect(result.emitted[1]?.fragment).toEqual({ items: ["a"] });
  });
  test("removed identity element overrides the whole array", () => {
    const result = check([
      prefix("dist", endpoints([{ name: "a" }, { name: "b" }])),
      prefix("local", endpoints([{ name: "a" }])),
    ]);
    expect(result.emitted[0]?.fragment).toEqual(endpoints([{ name: "a" }, { name: "b" }]));
    expect(result.emitted[1]?.fragment).toEqual({
      services: { web: { endpoints: override([{ name: "a" }]) } },
    });
  });
  test("changed identity element emits alone", () => {
    const result = check([
      prefix("dist", endpoints([{ name: "a", x: 1 }, { name: "b" }])),
      prefix("local", endpoints([{ name: "a", x: 2 }, { name: "b" }])),
    ]);
    expect(result.emitted[1]?.fragment).toEqual(endpoints([{ name: "a", x: 2 }]));
  });
  test("additive changes retain every effective prefix and minimal map deltas", () => {
    const prefixes = [
      prefix("dist", { config: { a: 1 } }),
      prefix("canonical", { config: { a: 1, b: 2 } }),
      prefix("local", { config: { a: 3, b: 2 }, extra: true }),
    ];
    const result = check(prefixes);
    prefixes.forEach(({ desired }, index) => {
      expect(mergeLandofiles(result.emitted.slice(0, index + 1).map(({ fragment }) => fragment))).toEqual(
        desired,
      );
    });
    expect(result.emitted[1]?.fragment).toEqual({ config: { b: 2 } });
  });
  test("add/remove/re-add keeps the reset in the removal layer", () => {
    const result = check([
      prefix("dist", { service: { type: "redis" } }),
      prefix("canonical", {}),
      prefix("user", { service: { type: "redis:7" } }),
    ]);
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([
      { service: { type: "redis" } },
      { service: reset() },
      { service: { type: "redis:7" } },
    ]);
  });
  test("deterministic sorted output does not mutate input", () => {
    const prefixes = [prefix("dist", { z: 1, a: { z: 2, b: 3 } }), prefix("local", { z: 1, a: { b: 4 } })];
    const before = structuredClone(prefixes);
    const result = check(prefixes);
    expect(check(prefixes)).toEqual(result);
    expect(prefixes).toEqual(before);
    for (const { fragment } of result.emitted) sorted(fragment);
  });
  test("unrelated base field stays at base", () => {
    const result = check([
      prefix("base", { name: "app" }),
      prefix("dist", { name: "app", services: { redis: {} } }),
      prefix("local", { name: "app", services: {} }),
    ]);
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([
      { name: "app" },
      { services: { redis: {} } },
      { services: { redis: reset() } },
    ]);
  });
  test("removing a field inside an identity item overrides the whole array", () => {
    const result = check([
      prefix("dist", endpoints([{ name: "a", config: { x: 1, y: 2 } }, { name: "b" }])),
      prefix("local", endpoints([{ name: "a", config: { x: 1 } }, { name: "b" }])),
    ]);
    expect(result.emitted[1]?.fragment).toEqual({
      services: { web: { endpoints: override([{ name: "a", config: { x: 1 } }, { name: "b" }]) } },
    });
  });
  test("filter kind replacement needs no relocation", () => {
    check([
      prefix("dist", routes([{ hostname: "a.test", filters: [{ name: "a", kind: "redirect", to: "/" }] }])),
      prefix(
        "local",
        routes([{ hostname: "a.test", filters: [{ name: "a", kind: "addPrefix", prefix: "/x" }] }]),
      ),
    ]);
  });
  test("reset leaves every earlier contributing layer unchanged", () => {
    const result = check([
      prefix("dist", { config: { a: 1, b: 2 } }),
      prefix("canonical", { config: { a: 3, b: 2 } }),
      {
        ...prefix("local", { config: { a: 3 } }),
        sourceIds: [ConfigTranslateSourceId.make("dist"), ConfigTranslateSourceId.make("local")],
      },
    ]);
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([
      { config: { a: 1, b: 2 } },
      { config: { a: 3 } },
      { config: { b: reset() } },
    ]);
  });
  test("empty input has an empty result", () => {
    expect(check([])).toEqual({ emitted: [] });
  });
  test.each([
    {
      label: "obsolete child",
      before: [{ name: "a", obsolete: true }, { name: "b" }],
      after: [{ name: "a" }, { name: "b" }],
    },
    { label: "pure reorder", before: [{ name: "a" }, { name: "b" }], after: [{ name: "b" }, { name: "a" }] },
    { label: "identity-key change", before: [{ name: "x", id: "1" }], after: [{ id: "1" }] },
    { label: "duplicate identities", before: [{ name: "a" }], after: [{ name: "a" }, { name: "a" }] },
    {
      label: "cross-key collision",
      before: [{ name: "a", id: "1" }, { id: "1" }],
      after: [{ name: "a", id: "1", x: 1 }, { id: "1" }],
    },
  ])("opaque arrays replace without relocation: $label", ({ before, after }) => {
    const result = check([prefix("dist", { items: before }), prefix("local", { items: after })]);
    expect(mergeLandofiles(result.emitted.map(({ fragment }) => fragment))).toEqual({ items: after });
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([{ items: before }, { items: after }]);
  });
  test("reintroduced item precedes a retained item exactly", () => {
    const result = check([
      prefix("dist", endpoints([{ name: "a" }, { name: "b" }])),
      prefix("canonical", endpoints([{ name: "b" }])),
      prefix("user", endpoints([{ name: "a" }, { name: "b" }])),
    ]);
    expect(result.emitted[2]?.fragment).toEqual({
      services: { web: { endpoints: override([{ name: "a" }, { name: "b" }]) } },
    });
  });
  test("representable append emits only the new element", () => {
    const result = check([
      prefix("dist", endpoints([{ name: "a" }])),
      prefix("local", endpoints([{ name: "a" }, { name: "b" }])),
    ]);
    expect(result.emitted[1]?.fragment).toEqual(endpoints([{ name: "b" }]));
  });
  test("emits an empty object route array in the higher layer without relocation", () => {
    // Given translated Lando 3 prefixes that clear inherited object routes.
    const base = { services: { web: { routes: [{ hostname: "web.example.test" }] } } };
    const local = { services: { web: { routes: [] } } };
    // When the translator plans replayable layer fragments.
    const result = check([prefix("dist", base), prefix("local", local)]);
    // Then clearing stays in the higher layer, without a needs-review relocation.
    expect(result.emitted.map(({ fragment }) => fragment)).toEqual([base, local]);
  });
  test("clearing nested filters emits the changed route without relocation", () => {
    const result = check([
      prefix("dist", {
        services: {
          web: {
            routes: [
              { hostname: "a.test", filters: [{ kind: "redirect", to: "/" }] },
              { hostname: "b.test" },
            ],
          },
        },
      }),
      prefix("local", {
        services: { web: { routes: [{ hostname: "a.test", filters: [] }, { hostname: "b.test" }] } },
      }),
    ]);
    expect(result.emitted[1]?.fragment).toEqual({
      services: { web: { routes: [{ hostname: "a.test", filters: [] }] } },
    });
  });
  test("replay accepts filter replacement despite removed nested fields", () => {
    check([
      prefix("dist", {
        ...routes([
          { hostname: "a.test", filters: [{ name: "f", kind: "redirect", to: "/", config: { old: true } }] },
        ]),
      }),
      prefix("local", {
        ...routes([{ hostname: "a.test", filters: [{ name: "f", kind: "addPrefix", prefix: "/new" }] }]),
      }),
    ]);
  });
});

test("a changed config entry is written whole, because a higher layer replaces it", () => {
  const plan = planLayerDeltas([
    {
      layer: "dist",
      sourceIds: [],
      desired: { configs: { a: { file: "./a", name: "x" }, b: { file: "./b" } } },
    },
    {
      layer: "local",
      sourceIds: [],
      desired: { configs: { a: { file: "./a2", name: "x" }, b: { file: "./b" } } },
    },
  ]);
  expect(plan.emitted[1]?.fragment).toEqual({ configs: { a: { file: "./a2", name: "x" } } });
});
