import { expect, test } from "bun:test";
import { serviceTypes } from "@lando/service-lando";
import { formatCanarySummary, loadNewerUpstreamCycles } from "../../../scripts/stock-artifact-age-canary.ts";
import {
  STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS,
  STOCK_ARTIFACT_UPSTREAM_PRODUCTS,
  collectStockArtifactUpstreamCycles,
  selectNewerUpstreamCycles,
  upstreamCycleApiUrl,
} from "../../../scripts/stock-artifact-upstream-cycles.ts";

const now = Date.parse("2026-12-03T00:00:00Z");

const cycle = (
  value: string,
  options: {
    readonly releaseDate?: string;
    readonly eol?: boolean | string;
    readonly lts?: boolean | string;
  } = {},
) => ({
  cycle: value,
  releaseDate: options.releaseDate ?? "2026-01-01",
  eol: options.eol ?? false,
  ...(options.lts === undefined ? {} : { lts: options.lts }),
});

test("maps service ids to product slugs without touching ServiceType or bump-workflow services", () => {
  expect(STOCK_ARTIFACT_UPSTREAM_PRODUCTS).toEqual({
    postgres: "postgresql",
    mariadb: "mariadb",
    mysql: "mysql",
    redis: "redis",
    valkey: "valkey",
    mongodb: "mongodb",
    rabbitmq: "rabbitmq",
    solr: "solr",
    elasticsearch: "elasticsearch",
    opensearch: "opensearch",
    varnish: "varnish",
  });
  for (const id of STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS) {
    expect(id in STOCK_ARTIFACT_UPSTREAM_PRODUCTS).toBe(false);
  }
  for (const service of serviceTypes.values()) {
    expect(service).not.toHaveProperty("endoflife");
    expect(service).not.toHaveProperty("eolProduct");
  }
});

test("compares MariaDB at catalog minor depth and prefers LTS over short-term cycles", () => {
  const selected = selectNewerUpstreamCycles(
    ["10.11", "11.4", "11.8"],
    [
      cycle("13.1", { lts: false, releaseDate: "2026-11-21" }),
      cycle("13.0", { lts: false, releaseDate: "2026-09-15" }),
      cycle("12.3", { lts: true, releaseDate: "2026-05-28" }),
      cycle("12.2", { lts: false, releaseDate: "2026-02-13" }),
      cycle("11.8", { lts: true, releaseDate: "2025-06-04" }),
      cycle("10.5", { lts: true, eol: "2025-06-24", releaseDate: "2020-06-24" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "11.8",
    newer: [{ cycle: "12.3", releaseDate: "2026-05-28" }],
  });
});

test("normalizes Redis minors to the catalog major and reports one newer cycle", () => {
  const selected = selectNewerUpstreamCycles(
    ["7"],
    [
      cycle("8.12", { releaseDate: "2026-11-22" }),
      cycle("8.10", { releaseDate: "2026-07-29" }),
      cycle("7.4", { releaseDate: "2024-07-29" }),
      cycle("7.0", { eol: "2024-07-29", releaseDate: "2022-04-27" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "7",
    newer: [{ cycle: "8.12", releaseDate: "2026-11-22" }],
  });
});

test("skips EOL cycles and reports PostgreSQL 19 against catalog 18", () => {
  const selected = selectNewerUpstreamCycles(
    ["15", "16", "17", "18"],
    [
      cycle("19", { eol: "2031-11-19", releaseDate: "2026-11-19" }),
      cycle("18", { eol: "2030-11-14", releaseDate: "2025-09-25" }),
      cycle("13", { eol: "2025-11-13", releaseDate: "2020-09-24" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "18",
    newer: [{ cycle: "19", releaseDate: "2026-11-19" }],
  });
});

test("adding the reported catalog version clears the finding", () => {
  const cycles = [
    cycle("12.3", { lts: true, releaseDate: "2026-05-28" }),
    cycle("11.8", { lts: true, releaseDate: "2025-06-04" }),
  ];
  expect(selectNewerUpstreamCycles(["10.11", "11.4", "11.8"], cycles, now)?.newer).toEqual([
    { cycle: "12.3", releaseDate: "2026-05-28" },
  ]);
  expect(selectNewerUpstreamCycles(["10.11", "11.4", "11.8", "12.3"], cycles, now)?.newer).toEqual([]);
});

test("non-LTS products report the newest cycle per major, not every non-EOL minor", () => {
  const selected = selectNewerUpstreamCycles(
    ["8"],
    [
      cycle("9.5", { releaseDate: "2026-08-04" }),
      cycle("9.4", { releaseDate: "2026-05-05" }),
      cycle("8.19", { releaseDate: "2025-07-29" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "8",
    newer: [{ cycle: "9.5", releaseDate: "2026-08-04" }],
  });
});

test("fetches each product once from injected fetch and skips catalogs without versions", async () => {
  const urls: string[] = [];
  const types = new Map([
    ["postgres", { versions: ["18"] }],
    ["mariadb", { versions: ["11.8"] }],
    ["redis", { versions: ["7"] }],
    ["valkey", {}],
    ["node", { versions: ["22", "24"] }],
    ["tomcat", { versions: ["11"] }],
  ]);
  const report = await collectStockArtifactUpstreamCycles({
    now: () => now,
    serviceTypes: types,
    fetch: async (url) => {
      urls.push(url);
      if (url === upstreamCycleApiUrl("postgresql")) {
        return Response.json([cycle("19", { releaseDate: "2026-11-19" })]);
      }
      if (url === upstreamCycleApiUrl("mariadb")) {
        return Response.json([cycle("12.3", { lts: true, releaseDate: "2026-05-28" })]);
      }
      if (url === upstreamCycleApiUrl("redis")) {
        return Response.json([cycle("8.12", { releaseDate: "2026-11-22" })]);
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  expect(urls.sort()).toEqual(
    ["mariadb", "postgresql", "redis"].map((product) => upstreamCycleApiUrl(product)),
  );
  expect(report.fetchError).toBeUndefined();
  expect(report.findings).toEqual([
    { service: "mariadb", catalogMax: "11.8", cycle: "12.3", releaseDate: "2026-05-28" },
    { service: "postgres", catalogMax: "18", cycle: "19", releaseDate: "2026-11-19" },
    { service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" },
  ]);
});

test("a fetch failure is one warning payload and still returns findings from other products", async () => {
  const report = await collectStockArtifactUpstreamCycles({
    now: () => now,
    serviceTypes: new Map([
      ["postgres", { versions: ["18"] }],
      ["redis", { versions: ["7"] }],
    ]),
    fetch: async (url) => {
      if (url === upstreamCycleApiUrl("postgresql")) return new Response(null, { status: 503 });
      if (url === upstreamCycleApiUrl("redis")) {
        return Response.json([cycle("8.12", { releaseDate: "2026-11-22" })]);
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  expect(report.fetchError).toBe("Failed to fetch postgresql: HTTP 503");
  expect(report.failedProducts).toEqual(["postgresql"]);
  expect(report.findings).toEqual([
    { service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" },
  ]);
  const caught = await loadNewerUpstreamCycles({
    now: () => now,
    serviceTypes: new Map([["redis", { versions: ["7"] }]]),
    fetch: async () => {
      throw new Error("network down");
    },
  });
  expect(caught).toEqual({
    findings: [],
    failedProducts: ["redis"],
    fetchError: "Failed to fetch redis: network down",
  });
});

test("the canary summary lists newer upstream cycles", () => {
  const markdown = formatCanarySummary(
    [{ tag: "redis:7", verdict: "fresh", rebuiltAtMs: now, source: "hub-last-updated" }],
    now,
    { findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }] },
  );
  expect(markdown).toContain("## Newer upstream cycles");
  expect(markdown).toContain("| `redis` | `7` | `8.12` | 2026-11-22 |");
  expect(formatCanarySummary([], now)).toContain("## Newer upstream cycles\n\nNone.");
});

test("a total upstream fetch failure prints Not checked instead of None", () => {
  const markdown = formatCanarySummary([], now, {
    fetchError: "Failed to fetch redis: HTTP 503",
    failedProducts: ["redis"],
  });
  expect(markdown).toContain("## Newer upstream cycles\n\nNot checked: Failed to fetch redis: HTTP 503");
  expect(markdown).not.toContain("## Newer upstream cycles\n\nNone.");
});

test("a partial upstream fetch failure lists findings and names products that failed", () => {
  const markdown = formatCanarySummary([], now, {
    findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }],
    fetchError: "Failed to fetch postgresql: HTTP 503",
    failedProducts: ["postgresql"],
  });
  expect(markdown).toContain("| `redis` | `7` | `8.12` | 2026-11-22 |");
  expect(markdown).toContain("Not checked: postgresql");
  expect(markdown).not.toContain("## Newer upstream cycles\n\nNone.");
});
