import { expect, test } from "bun:test";
import { RouteInputError } from "@lando/sdk/errors";
import {
  ROUTE_PATH_WEIGHT_CAP,
  ROUTE_PRIORITY_DIAGNOSTIC,
  ROUTE_PRIORITY_EXACT_BASE,
  ROUTE_PRIORITY_MAX,
  ROUTE_PRIORITY_WILDCARD_BASE,
  RoutePlan,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { makeRouteAccumulator, prioritizeRoutes, routePriority } from "../../src/planner/route-identity.ts";

const route = (overrides: Partial<RoutePlan> = {}): RoutePlan =>
  Schema.decodeUnknownSync(RoutePlan)({
    hostname: "app.example.test",
    scheme: "https",
    service: "web",
    backend: { service: "web", protocol: "http", port: 80 },
    ...overrides,
  });

test.each(["http", "https"] as const)(
  "rejects conflicting %s overlap with both before provider action",
  async (scheme) => {
    // Given
    const accumulator = makeRouteAccumulator();
    await Effect.runPromise(
      accumulator.add(route({ scheme: "both" }), {
        path: ["services", "web", "routes", 0],
        file: "/app/base.yml",
      }),
    );
    // When
    const result = await Effect.runPromise(
      Effect.result(
        accumulator.add(route({ scheme, filters: [{ kind: "addPrefix", prefix: "/v2" }] }), {
          path: ["services", "web", "routes", 1],
          file: "/app/local.yml",
        }),
      ),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) throw new Error("expected conflict");
    expect(result.failure).toBeInstanceOf(RouteInputError);
    expect(result.failure).toMatchObject({
      file: "/app/local.yml",
      path: ["services", "web", "routes", 1],
      otherPath: ["services", "web", "routes", 0],
      otherFile: "/app/base.yml",
    });
    expect(result.failure.message).toContain("/app/base.yml:services.web.routes[0]");
  },
);

test.each([true, false])(
  "dedupes equivalent partial scheme overlap when both comes first: %s",
  async (bothFirst) => {
    // Given
    const accumulator = makeRouteAccumulator();
    const inputs = bothFirst ? (["both", "http", "https"] as const) : (["http", "https", "both"] as const);
    // When
    for (const scheme of inputs)
      await Effect.runPromise(accumulator.add(route({ scheme, filters: [] }), { path: ["routes", scheme] }));
    // Then
    expect(
      accumulator.routes
        .flatMap((item) => (item.scheme === "both" ? ["http", "https"] : [item.scheme]))
        .sort(),
    ).toEqual(["http", "https"]);
  },
);

test("dedupes filter execution semantics regardless of merge identity names", async () => {
  // Given
  const accumulator = makeRouteAccumulator();
  await Effect.runPromise(
    accumulator.add(route({ filters: [{ kind: "redirect", name: "first", to: "https://new.test" }] }), {
      path: ["routes", 0],
    }),
  );
  // When
  const refs = await Effect.runPromise(
    accumulator.add(
      route({ filters: [{ kind: "redirect", name: "second", to: "https://new.test", permanent: false }] }),
      { path: ["routes", 1] },
    ),
  );
  // Then
  expect(refs).toEqual([{ index: 0 }]);
  expect(accumulator.routes).toHaveLength(1);
});

test("rejects a different selected backend port for the same listener match", async () => {
  // Given
  const accumulator = makeRouteAccumulator();
  const first = route();
  await Effect.runPromise(accumulator.add(first, { path: ["routes", 0] }));
  // When
  const result = await Effect.runPromise(
    Effect.result(
      accumulator.add(route({ endpoint: 8080, backend: { ...first.backend, port: 8080 } }), {
        path: ["routes", 1],
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
});

test("dedupes omitted filters and empty filters, and hostname case", async () => {
  // Given
  const accumulator = makeRouteAccumulator();
  await Effect.runPromise(accumulator.add(route(), { path: ["routes", 0] }));
  // When
  const refs = await Effect.runPromise(
    accumulator.add(route({ hostname: "APP.example.test", filters: [] }), { path: ["routes", 1] }),
  );
  // Then
  expect(refs).toEqual([{ index: 0 }]);
});

test("ranks a fixed corpus at fixed priorities", () => {
  const routes = [
    route({ hostname: "*.a.test" }),
    route({ hostname: "*.a.test", pathPrefix: "/api" }),
    route({ hostname: "api*.a.test" }),
    route({ hostname: "a.*.b.test" }),
    route({ hostname: "lets.combine.*.lndo.site", pathPrefix: "/everything/for-real" }),
    route({ hostname: "www.a.test" }),
    route({ hostname: "www.a.test", pathPrefix: "/" }),
    route({ hostname: "www.a.test", pathPrefix: "/api" }),
    route({ hostname: "127.0.0.1" }),
  ];

  const ranked = prioritizeRoutes(routes);

  expect(ranked.map(({ priority }) => priority)).toEqual([3, 6, 3, 3, 22, 65540, 65540, 65543, 65540]);
});

test("keeps the minimum exact priority above the capped maximum wildcard priority", () => {
  // Given
  const routes = [
    route({ hostname: "www.a.test" }),
    route({ hostname: "*.a.test", pathPrefix: `/${"x".repeat(70_000)}` }),
  ];
  // When
  const [exact, wildcard] = prioritizeRoutes(routes);
  // Then
  if (exact === undefined || wildcard === undefined) throw new Error("expected both ranked routes");
  expect(exact.priority).toBeGreaterThan(wildcard.priority);
  expect(exact.priority).toBe(ROUTE_PRIORITY_EXACT_BASE + "/".length);
  expect(wildcard.priority).toBe(ROUTE_PRIORITY_WILDCARD_BASE + ROUTE_PATH_WEIGHT_CAP);
});

test.each(["www.a.test", "*.a.test"])("increases priority with path length within %s", (hostname) => {
  // Given
  const routes = ["/", "/a", "/ab"].map((pathPrefix) => route({ hostname, pathPrefix }));
  // When
  const [root, short, long] = prioritizeRoutes(routes);
  // Then
  if (root === undefined || short === undefined || long === undefined)
    throw new Error("expected all three ranked paths");
  expect(short.priority).toBeGreaterThan(root.priority);
  expect(long.priority).toBeGreaterThan(short.priority);
});

test.each(["www.a.test", "*.a.test"])(
  "keeps %s priority identical alone, with 1000 other routes, and after reversal",
  (hostname) => {
    // Given
    const target = route({ hostname, pathPrefix: "/api" });
    const routes = [
      target,
      ...Array.from({ length: 1000 }, (_, index) =>
        route({ hostname: index % 2 === 0 ? `*.other-${index}.test` : `other-${index}.test` }),
      ),
    ];
    // When
    const alone = prioritizeRoutes([target])[0];
    const inPlan = prioritizeRoutes(routes).find((item) => item.hostname === hostname);
    const reversed = prioritizeRoutes([...routes].reverse()).find((item) => item.hostname === hostname);
    // Then
    expect(alone).toBeDefined();
    expect(inPlan).toBeDefined();
    expect(reversed).toBeDefined();
    expect(inPlan?.priority).toBe(alone?.priority);
    expect(reversed?.priority).toBe(alone?.priority);
    expect(reversed?.priority).toBe(inPlan?.priority);
  },
);

test.each([
  [route({ hostname: "*.a.test" }), route({ hostname: "*.z.test" })],
  [route({ hostname: "www.a.test", pathPrefix: "/x" }), route({ hostname: "www.b.test", pathPrefix: "/y" })],
])("gives equal priority to equally specific routes: %o and %o", (first, second) => {
  // Given
  const routes = [first, second];
  // When
  const [left, right] = prioritizeRoutes(routes);
  // Then
  expect(left).toBeDefined();
  expect(right).toBeDefined();
  expect(left?.priority).toBe(right?.priority);
});

test("keeps every priority inside the published space and above diagnostics", () => {
  // Given
  const routes = [
    route({ hostname: "*.a.test" }),
    route({ hostname: "www.a.test" }),
    route({ hostname: "*.z.test", pathPrefix: `/${"x".repeat(70_000)}` }),
    route({ hostname: "www.z.test", pathPrefix: `/${"x".repeat(70_000)}` }),
  ];
  // When
  const ranked = prioritizeRoutes(routes);
  // Then
  for (const item of ranked) {
    expect(item.priority).toBeGreaterThanOrEqual(ROUTE_PRIORITY_WILDCARD_BASE);
    expect(item.priority).toBeLessThanOrEqual(ROUTE_PRIORITY_MAX);
    expect(item.priority).toBeGreaterThan(ROUTE_PRIORITY_DIAGNOSTIC);
  }
});

const MAX_PREFIX_LENGTH = ROUTE_PATH_WEIGHT_CAP + 3;
const longestPrefix = `/${"p".repeat(MAX_PREFIX_LENGTH - 1)}`;
const hostnameClasses = [
  { name: "wildcard", hostname: "*.app.lndo.site", base: 2, band: [2, 65_538] },
  { name: "exact", hostname: "app.lndo.site", base: 65_539, band: [65_539, 131_075] },
] as const;
/** Rank of every path-prefix length 1..MAX_PREFIX_LENGTH, indexed by length - 1. */
const ranksByLength = (hostname: string): readonly number[] => {
  const base = route({ hostname });
  return Array.from({ length: MAX_PREFIX_LENGTH }, (_, index) =>
    routePriority({ ...base, pathPrefix: longestPrefix.slice(0, index + 1) }),
  );
};

test.each(hostnameClasses)(
  "ranks the $name hostname class at its base plus the capped prefix length, inside its band, for prefix lengths 1..cap+3",
  ({ hostname, base, band: [low, high] }) => {
    // Given every admissible path-prefix length up to three past the cap
    // When each route is ranked
    const ranks = ranksByLength(hostname);
    // Then each rank follows the rule and stays inside the class's band and the published space
    const wrong = ranks.flatMap((rank, index) => {
      const length = index + 1;
      const expected = base + Math.min(length, ROUTE_PATH_WEIGHT_CAP);
      return rank === expected && rank >= low && rank <= high && rank <= ROUTE_PRIORITY_MAX
        ? []
        : [{ length, rank, expected }];
    });
    expect(wrong).toEqual([]);
  },
);

test.each(hostnameClasses)(
  "raises the $name hostname class rank strictly with prefix length up to the cap and holds it above, for lengths 1..cap+3",
  ({ hostname }) => {
    // Given the ranks of every prefix length
    const ranks = ranksByLength(hostname);
    // When consecutive lengths are compared
    const outOfOrder = ranks.slice(1).flatMap((rank, index) => {
      const length = index + 2;
      const previous = ranks[index] ?? Number.NaN;
      const ordered = length <= ROUTE_PATH_WEIGHT_CAP ? rank > previous : rank === previous;
      return ordered ? [] : [{ length, previous, rank }];
    });
    // Then rank grows until the cap and is constant past it
    expect(outOfOrder).toEqual([]);
  },
);

test("ranks every exact route above every wildcard route for prefix lengths 1..cap+3", () => {
  // Given the ranks of both hostname classes at every prefix length
  const wildcard = ranksByLength("*.app.lndo.site");
  const exact = ranksByLength("app.lndo.site");
  // When the lowest exact rank meets the highest wildcard rank
  // Then the exact band lies wholly above the wildcard band
  expect(Math.min(...exact)).toBeGreaterThan(Math.max(...wildcard));
});

test.each(["*.App.Lndo.Site", "APP.LNDO.SITE"])("ranks %s as its lowercase spelling", (hostname) => {
  // Given a hostname spelled with capitals
  const upper = route({ hostname, pathPrefix: "/api" });
  const lower = route({ hostname: hostname.toLowerCase(), pathPrefix: "/api" });
  // When both spellings are ranked
  // Then case does not change the rank
  expect(routePriority(upper)).toBe(routePriority(lower));
});

test("preserves route array length and input indexes when assigning priorities", () => {
  // Given
  const routes = [
    route({ hostname: "*.z.test" }),
    route({ hostname: "www.a.test", pathPrefix: "/a" }),
    route({ hostname: "www.a.test", pathPrefix: "/ab" }),
    route({ hostname: "*.a.test" }),
  ];
  // When
  const ranked = prioritizeRoutes(routes);
  // Then
  expect(ranked).toHaveLength(routes.length);
  expect(ranked.map(({ hostname, pathPrefix }) => [hostname, pathPrefix])).toEqual(
    routes.map(({ hostname, pathPrefix }) => [hostname, pathPrefix]),
  );
});
