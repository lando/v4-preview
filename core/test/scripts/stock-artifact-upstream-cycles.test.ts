import { expect, test } from "bun:test";
import { serviceTypes } from "@lando/service-lando";
import type { GuideImageCheckRow, GuideImageReport } from "../../../scripts/guide-image-report.ts";
import { loadNewerUpstreamCycles } from "../../../scripts/stock-artifact-age-canary.ts";
import { STOCK_DEFAULT_SERVICE_IMAGES } from "../../../scripts/stock-artifact-inventory.ts";
import { formatCanarySummary, formatCanaryWarnings } from "../../../scripts/stock-artifact-report.ts";
import {
  STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS,
  STOCK_ARTIFACT_UPSTREAM_PRODUCTS,
  assessCatalogEol,
  collectStockArtifactUpstreamCycles,
  extractImageTagVersion,
  normalizeProductCycles,
  resolveServiceCatalogPins,
  selectNewerUpstreamCycles,
  upstreamCycleApiUrl,
} from "../../../scripts/stock-artifact-upstream-cycles.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const noSleep = async () => undefined;
const emptyGuide: GuideImageReport = { rows: [] };

const cycle = (
  value: string,
  options: {
    readonly releaseLabel?: string | null;
    readonly releaseDate?: string | null;
    readonly eol?: boolean | string | null;
    readonly lts?: boolean | string | null;
  } = {},
) => ({
  cycle: value,
  ...(options.releaseLabel === undefined ? {} : { releaseLabel: options.releaseLabel }),
  releaseDate: options.releaseDate === undefined ? "2026-01-01" : options.releaseDate,
  eol: options.eol === undefined ? false : options.eol,
  ...(options.lts === undefined ? {} : { lts: options.lts }),
});

test("maps stock services to endoflife.date slugs without dead entries or ServiceType fields", () => {
  const excluded = new Set<string>(STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS);
  const documentedUnmappedVersioned = new Set(["adminer"]);

  for (const id of STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS) {
    expect(id in STOCK_ARTIFACT_UPSTREAM_PRODUCTS).toBe(false);
  }
  for (const service of Object.keys(STOCK_ARTIFACT_UPSTREAM_PRODUCTS)) {
    const pins = resolveServiceCatalogPins(service, serviceTypes, STOCK_DEFAULT_SERVICE_IMAGES);
    expect({ service, pins }).not.toEqual({ service, pins: undefined });
    expect(selectNewerUpstreamCycles(pins ?? [], [], now)).toBeDefined();
  }
  for (const [id, service] of serviceTypes.entries()) {
    expect(service).not.toHaveProperty("endoflife");
    expect(service).not.toHaveProperty("eolProduct");
    if (service.versions === undefined || service.versions.length === 0) continue;
    const family = id.split(":")[0] ?? id;
    const accounted =
      family in STOCK_ARTIFACT_UPSTREAM_PRODUCTS ||
      excluded.has(family) ||
      documentedUnmappedVersioned.has(family);
    expect({ family, accounted }).toEqual({ family, accounted: true });
  }
});

test("extracts numeric versions from stock default image tags", () => {
  expect(extractImageTagVersion("valkey/valkey:8")).toBe("8");
  expect(extractImageTagVersion("httpd:2.4-alpine")).toBe("2.4");
  expect(extractImageTagVersion("traefik:v3.8")).toBe("3.8");
  expect(extractImageTagVersion("caddy:2-alpine")).toBe("2");
  expect(extractImageTagVersion("getmeili/meilisearch:v1.11")).toBe("1.11");
  expect(extractImageTagVersion(`valkey/valkey:8@sha256:${"0".repeat(64)}`)).toBe("8");
  expect(extractImageTagVersion("localhost:5000/valkey")).toBeUndefined();
  expect(extractImageTagVersion("phpmyadmin:latest")).toBeUndefined();
  expect(extractImageTagVersion("example:8rc1")).toBeUndefined();
});

test("filters nginx to even-minor stable branches and maps SQL Server years from releaseLabel", () => {
  const nginxCycles = normalizeProductCycles("nginx", [
    cycle("1.31", { releaseDate: "2026-05-13" }),
    cycle("1.30", { releaseDate: "2026-04-14" }),
    cycle("1.29", { eol: "2026-05-13", releaseDate: "2025-06-24" }),
  ]);
  expect(selectNewerUpstreamCycles(["1.30"], nginxCycles, now)).toEqual({
    catalogMax: "1.30",
    newer: [],
  });
  const nginxWith132 = normalizeProductCycles("nginx", [
    cycle("1.32", { releaseDate: "2026-11-01" }),
    ...nginxCycles,
  ]);
  expect(selectNewerUpstreamCycles(["1.30"], nginxWith132, now)).toEqual({
    catalogMax: "1.30",
    newer: [{ cycle: "1.32", releaseDate: "2026-11-01" }],
  });

  const mssqlCycles = normalizeProductCycles("mssql", [
    cycle("17.0", { releaseLabel: "2025", releaseDate: "2025-11-18", eol: "2036-01-06" }),
    cycle("16.0", { releaseLabel: "2022 '__CODENAME__'", releaseDate: "2022-11-16", eol: "2033-01-11" }),
    cycle("13.0-sp3", { releaseLabel: "2016 SP3", releaseDate: "2021-09-15", eol: "2026-07-14" }),
    cycle("15.0", { releaseLabel: "2019 '__CODENAME__'", releaseDate: "2019-11-04", eol: "2030-01-08" }),
  ]);
  expect(selectNewerUpstreamCycles(["2019", "2022"], mssqlCycles, now)).toEqual({
    catalogMax: "2022",
    newer: [{ cycle: "2025", releaseDate: "2025-11-18" }],
  });
  expect(assessCatalogEol("mssql", ["2019", "2022"], mssqlCycles, now)).toEqual([]);
});

test("refines catalog keys with deeper pinned artifact tags for meilisearch and elasticsearch", () => {
  const types = new Map([
    ["meilisearch", { versions: ["1"], artifacts: { "1": "getmeili/meilisearch:v1.11" } }],
    [
      "elasticsearch",
      {
        versions: ["8"],
        artifacts: { "8": "docker.elastic.co/elasticsearch/elasticsearch:8.19.25" },
      },
    ],
  ]);
  const meiliPins = resolveServiceCatalogPins("meilisearch", types);
  expect(meiliPins).toEqual([{ catalog: "1", version: "1.11" }]);
  const meiliCycles = [
    cycle("1.59", { releaseDate: "2026-11-30", eol: false }),
    cycle("1.11", { releaseDate: "2024-11-04", eol: "2024-12-23" }),
  ];
  expect(selectNewerUpstreamCycles(meiliPins ?? [], meiliCycles, now)).toEqual({
    catalogMax: "1 (1.11)",
    newer: [{ cycle: "1.59", releaseDate: "2026-11-30" }],
  });
  expect(assessCatalogEol("meilisearch", meiliPins ?? [], meiliCycles, now)).toEqual([
    {
      service: "meilisearch",
      version: "1 (1.11)",
      status: "eol",
      eolDate: "2024-12-23",
      allVersionsEol: true,
    },
  ]);

  const esPins = resolveServiceCatalogPins("elasticsearch", types);
  expect(esPins).toEqual([{ catalog: "8", version: "8.19.25" }]);
  const esCycles = [
    cycle("9.5", { releaseDate: "2026-08-04", eol: false }),
    cycle("8.19", { releaseDate: "2025-07-29", eol: "2027-07-15" }),
  ];
  expect(selectNewerUpstreamCycles(esPins ?? [], esCycles, now)).toEqual({
    catalogMax: "8 (8.19.25)",
    newer: [{ cycle: "9.5", releaseDate: "2026-08-04" }],
  });
  expect(assessCatalogEol("elasticsearch", esPins ?? [], esCycles, now)).toEqual([]);
});

test("assesses EOL and approaching-EOL catalog versions accurately across major and minor pins", () => {
  expect(
    assessCatalogEol(
      "php",
      ["8.1", "8.2", "8.6"],
      [
        cycle("8.6", { eol: "2030-12-31" }),
        cycle("8.2", { eol: "2026-12-31" }),
        cycle("8.1", { eol: "2025-12-31" }),
      ],
      now,
    ),
  ).toEqual([
    { service: "php", version: "8.1", status: "eol", eolDate: "2025-12-31", allVersionsEol: false },
    {
      service: "php",
      version: "8.2",
      status: "approaching",
      eolDate: "2026-12-31",
      daysUntilEol: 28,
      allVersionsEol: false,
    },
  ]);

  // Major pin "7" stays active when any matching 7.x minor is still supported.
  expect(
    assessCatalogEol(
      "redis",
      ["7"],
      [cycle("7.4", { eol: "2029-12-01" }), cycle("7.0", { eol: "2024-07-29" })],
      now,
    ),
  ).toEqual([]);

  // Major pin "3" is EOL once every matching 3.x minor is EOL.
  expect(
    assessCatalogEol(
      "rabbitmq",
      ["3", "4"],
      [cycle("4.4", { eol: "2027-07-31" }), cycle("3.13", { eol: "2024-09-30" })],
      now,
    ),
  ).toEqual([
    { service: "rabbitmq", version: "3", status: "eol", eolDate: "2024-09-30", allVersionsEol: false },
  ]);

  // Flags allVersionsEol when every cataloged version is EOL.
  expect(
    assessCatalogEol(
      "dotnet",
      ["8.0", "9.0"],
      [
        cycle("10", { eol: "2028-11-14" }),
        cycle("9", { eol: "2026-11-10" }),
        cycle("8", { eol: "2026-11-10" }),
      ],
      now,
    ),
  ).toEqual([
    { service: "dotnet", version: "8.0", status: "eol", eolDate: "2026-11-10", allVersionsEol: true },
    { service: "dotnet", version: "9.0", status: "eol", eolDate: "2026-11-10", allVersionsEol: true },
  ]);

  // Date-only EOL dates remain supported through that calendar day and expire at 00:00Z the next day.
  expect(
    assessCatalogEol(
      "php",
      ["8.2"],
      [cycle("8.2", { eol: "2026-12-31" })],
      Date.parse("2026-12-31T23:59:59Z"),
    ),
  ).toEqual([
    {
      service: "php",
      version: "8.2",
      status: "approaching",
      eolDate: "2026-12-31",
      daysUntilEol: 0,
      allVersionsEol: false,
    },
  ]);
  expect(
    assessCatalogEol(
      "php",
      ["8.2"],
      [cycle("8.2", { eol: "2026-12-31" })],
      Date.parse("2027-01-01T00:00:00Z"),
    ),
  ).toEqual([{ service: "php", version: "8.2", status: "eol", eolDate: "2026-12-31", allVersionsEol: true }]);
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

test("compares .NET minor catalog against single-part LTS cycles and clears once added", () => {
  const cycles = [
    cycle("11", { lts: false, eol: "2028-11-14", releaseDate: "2026-11-10" }),
    cycle("10", { lts: true, eol: "2028-11-14", releaseDate: "2025-11-11" }),
    cycle("9", { lts: false, eol: "2026-11-10", releaseDate: "2024-11-12" }),
    cycle("8", { lts: true, eol: "2026-11-10", releaseDate: "2023-11-14" }),
  ];
  expect(selectNewerUpstreamCycles(["8.0", "9.0"], cycles, now)).toEqual({
    catalogMax: "9.0",
    newer: [{ cycle: "10", releaseDate: "2025-11-11" }],
  });
  expect(selectNewerUpstreamCycles(["8.0", "9.0", "10.0"], cycles, now)).toEqual({
    catalogMax: "10.0",
    newer: [],
  });
});

test("ignores legacy LTS branches below the catalog max when newer majors are non-LTS", () => {
  const selected = selectNewerUpstreamCycles(
    ["5", "latest"],
    [
      cycle("6.0", { lts: false, eol: false, releaseDate: "2026-11-01" }),
      cycle("5.2", { lts: false, eol: false, releaseDate: "2022-05-11" }),
      cycle("4.9", { lts: true, eol: false, releaseDate: "2019-06-04" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "5",
    newer: [{ cycle: "6.0", releaseDate: "2026-11-01" }],
  });
});

test("treats past LTS dates as active LTS and ignores future LTS or release dates", () => {
  const selected = selectNewerUpstreamCycles(
    ["8.0", "8.4"],
    [
      cycle("10.0", { lts: true, eol: false, releaseDate: "2027-01-15" }),
      cycle("9.8", { lts: "2027-10-01", eol: false, releaseDate: "2026-10-01" }),
      cycle("9.7", { lts: "2026-04-21", eol: "2034-04-30", releaseDate: "2026-04-21" }),
      cycle("8.4", { lts: "2024-04-30", eol: "2032-04-30", releaseDate: "2024-04-30" }),
    ],
    now,
  );
  expect(selected).toEqual({
    catalogMax: "8.4",
    newer: [{ cycle: "9.7", releaseDate: "2026-04-21" }],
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

test("uses the max catalog pin depth for mixed-depth catalogs", () => {
  const cycles = [cycle("9.2", { releaseDate: "2026-10-01" }), cycle("10.0", { releaseDate: "2026-11-01" })];
  expect(selectNewerUpstreamCycles(["8.0", "9"], cycles, now)).toEqual({
    catalogMax: "9",
    newer: [{ cycle: "10.0", releaseDate: "2026-11-01" }],
  });
  expect(selectNewerUpstreamCycles(["8.0", "8"], [cycle("8.4", { releaseDate: "2026-10-01" })], now)).toEqual(
    {
      catalogMax: "8",
      newer: [],
    },
  );
});

test("skips EOL cycles and reports PostgreSQL 19 against catalog 18", () => {
  const selected = selectNewerUpstreamCycles(
    ["15", "16", "17", "18"],
    [
      cycle("19", { eol: "2031-11-19", releaseDate: "2026-11-19" }),
      cycle("18", { eol: "2030-11-14", releaseDate: "2025-09-25" }),
      cycle("13", { eol: "2025-11-13", releaseDate: "2020-09-24" }),
      cycle("20", { eol: "2026-02-31", releaseDate: "2026-10-01" }),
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

test("resolves direct, versioned-prefix, and default-image services once per product", async () => {
  const urls: string[] = [];
  const types = new Map([
    ["postgres", { versions: ["18"] }],
    ["php:8.5", { versions: ["8.5", "8.6"] }],
    ["php:8.6", { versions: ["8.5", "8.6"] }],
    ["go:1.22", { versions: ["1.22", "1.23"] }],
    ["valkey", {}],
    ["node", { versions: ["22", "24"] }],
    ["tomcat", { versions: ["11"] }],
  ]);
  const report = await collectStockArtifactUpstreamCycles({
    now: () => now,
    sleep: noSleep,
    serviceTypes: types,
    defaultImages: { valkey: "valkey/valkey:8", traefik: "traefik:v3.8" },
    fetch: async (url) => {
      urls.push(url);
      if (url === upstreamCycleApiUrl("postgresql")) {
        return Response.json([cycle("19", { releaseDate: "2026-11-19" })]);
      }
      if (url === upstreamCycleApiUrl("php")) {
        return Response.json([cycle("8.6", { releaseDate: "2026-11-19" })]);
      }
      if (url === upstreamCycleApiUrl("go")) {
        return Response.json([
          cycle("1.27", { releaseDate: "2026-08-19" }),
          cycle("1.23", { eol: "2025-08-12", releaseDate: "2024-08-13" }),
          cycle("1.22", { eol: "2025-02-11", releaseDate: "2024-02-06" }),
        ]);
      }
      if (url === upstreamCycleApiUrl("valkey")) {
        return Response.json([
          cycle("9.2", { releaseDate: "2026-11-19" }),
          cycle("9.0", { releaseDate: "2025-10-21" }),
        ]);
      }
      if (url === upstreamCycleApiUrl("traefik")) {
        return Response.json([cycle("3.9", { releaseDate: null, lts: null })]);
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  expect(urls.sort()).toEqual(
    ["go", "php", "postgresql", "traefik", "valkey"].map((product) => upstreamCycleApiUrl(product)),
  );
  expect(report.fetchError).toBeUndefined();
  expect(report.checkedProducts).toBe(5);
  expect(report.findings).toEqual([
    { service: "go", catalogMax: "1.23", cycle: "1.27", releaseDate: "2026-08-19" },
    { service: "postgres", catalogMax: "18", cycle: "19", releaseDate: "2026-11-19" },
    { service: "traefik", catalogMax: "3.8", cycle: "3.9", releaseDate: "unknown" },
    { service: "valkey", catalogMax: "8", cycle: "9.2", releaseDate: "2026-11-19" },
  ]);
  expect(report.eolFindings).toEqual([
    { service: "go", version: "1.22", status: "eol", eolDate: "2025-02-11", allVersionsEol: true },
    { service: "go", version: "1.23", status: "eol", eolDate: "2025-08-12", allVersionsEol: true },
  ]);
});

test("retries once on HTTP 429 or body read errors, rejects redirects, and enforces a moving deadline", async () => {
  const sleeps: number[] = [];
  const redirects: (RequestInit["redirect"] | undefined)[] = [];
  let redisAttempts = 0;
  const retried = await collectStockArtifactUpstreamCycles({
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    serviceTypes: new Map([["redis", { versions: ["7"] }]]),
    fetch: async (_url, init) => {
      redirects.push(init?.redirect);
      redisAttempts++;
      if (redisAttempts === 1) return new Response(null, { status: 429, headers: { "retry-after": "2" } });
      return Response.json([cycle("8.12", { releaseDate: "2026-11-22" })]);
    },
  });
  expect(redisAttempts).toBe(2);
  expect(redirects).toEqual(["error", "error"]);
  expect(sleeps).toEqual([2_000]);
  expect(retried).toEqual({
    findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }],
    eolFindings: [],
    checkedProducts: 1,
  });

  let streamAttempts = 0;
  const bodyRetry = await collectStockArtifactUpstreamCycles({
    now: () => now,
    sleep: noSleep,
    serviceTypes: new Map([["redis", { versions: ["7"] }]]),
    fetch: async () => {
      streamAttempts++;
      if (streamAttempts === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          text: async () => {
            throw new Error("connection reset");
          },
        } as unknown as Response;
      }
      return Response.json([cycle("8.12", { releaseDate: "2026-11-22" })]);
    },
  });
  expect(streamAttempts).toBe(2);
  expect(bodyRetry.findings).toEqual([
    { service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" },
  ]);

  let invalidAttempts = 0;
  const invalidJson = await collectStockArtifactUpstreamCycles({
    now: () => now,
    sleep: noSleep,
    serviceTypes: new Map([["redis", { versions: ["7"] }]]),
    fetch: async () => {
      invalidAttempts++;
      return new Response("{not-json", { status: 200 });
    },
  });
  expect(invalidAttempts).toBe(1);
  expect(invalidJson).toEqual({
    findings: [],
    eolFindings: [],
    checkedProducts: 1,
    failedProducts: ["redis"],
    fetchError: "Failed to fetch redis: invalid payload",
  });

  let current = now;
  let advancingFetches = 0;
  const exhausted = await collectStockArtifactUpstreamCycles({
    now: () => current,
    deadlineMs: now + 50,
    sleep: noSleep,
    serviceTypes: new Map([
      ["redis", { versions: ["7"] }],
      ["solr", { versions: ["9"] }],
    ]),
    fetch: async () => {
      advancingFetches++;
      current += 50;
      return new Response(null, { status: 503 });
    },
  });
  expect(advancingFetches).toBe(1);
  expect(exhausted).toEqual({
    findings: [],
    eolFindings: [],
    checkedProducts: 2,
    failedProducts: ["redis", "solr"],
    fetchError: "Failed to fetch redis: lookup budget exhausted; solr: lookup budget exhausted",
  });
});

test("a fetch failure is one warning payload, returns other findings, and load catches top-level throws", async () => {
  const report = await collectStockArtifactUpstreamCycles({
    now: () => now,
    sleep: noSleep,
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
    now: () => {
      throw new Error("clock unavailable");
    },
    serviceTypes: new Map([["redis", { versions: ["7"] }]]),
  });
  expect(caught).toEqual({
    findings: [],
    eolFindings: [],
    fetchError: "clock unavailable",
  });
});

test("renders EOL, newer cycles, collapsible fresh images, and inert untrusted text", () => {
  const markdown = formatCanarySummary(
    [
      { tag: "redis:7", verdict: "fresh", rebuiltAtMs: now, source: "hub-last-updated" },
      { tag: "example:1", verdict: "unknown", detail: "bad @everyone | `$(boom)`" },
    ],
    now,
    {
      checkedProducts: 2,
      eolFindings: [
        { service: "go", version: "1.23", status: "eol", eolDate: "2025-08-12", allVersionsEol: true },
        {
          service: "php",
          version: "8.2",
          status: "approaching",
          eolDate: "2026-12-31",
          daysUntilEol: 28,
          allVersionsEol: false,
        },
      ],
      findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22|@everyone" }],
    },
    emptyGuide,
  );
  expect(markdown).toContain("## End-of-life and approaching EOL (2)");
  expect(markdown).toContain("| `go` | `1.23` | EOL (entire catalog) | 2025-08-12 |");
  expect(markdown).toContain("| `php` | `8.2` | Approaching EOL (28 days) | 2026-12-31 |");
  expect(markdown).toContain("## Newer upstream cycles (1)");
  expect(markdown).toContain("| `redis` | `7` | `8.12` | `2026-11-22\\|@everyone` |");
  expect(markdown).toContain("`` bad @everyone \\| `$(boom)` ``");
  expect(markdown).toContain("<summary>Show 1 fresh image references</summary>");
  expect(formatCanarySummary([], now, {}, emptyGuide)).toContain("## Newer upstream cycles (0)\n\nNone.");
});

test("aggregates warnings to one per category and summarizes long lists", () => {
  const manyNewer = Array.from({ length: 15 }, (_, index) => ({
    service: `svc-${index}`,
    catalogMax: "1",
    cycle: "2",
    releaseDate: "2026-01-01",
  }));
  const warnings = formatCanaryWarnings(
    [
      { tag: "old:1", verdict: "stale", rebuiltAtMs: now - 100 * 86_400_000, source: "hub-last-updated" },
      { tag: "broken:1", verdict: "unknown", detail: "HTTP 503" },
    ],
    {
      eolFindings: [
        { service: "go", version: "1.23", status: "eol", eolDate: "2025-08-12", allVersionsEol: true },
        {
          service: "php",
          version: "8.2",
          status: "approaching",
          eolDate: "2026-12-31",
          daysUntilEol: 21,
          allVersionsEol: false,
        },
      ],
      findings: manyNewer,
      fetchError: "Failed to fetch redis: HTTP 503",
    },
    emptyGuide,
  );
  expect(warnings.map(({ title }) => title)).toEqual([
    "EOL stock services",
    "Approaching EOL stock services",
    "Newer upstream cycles",
    "Stale stock images",
    "Unknown stock image ages",
    "Upstream cycle lookup",
  ]);
  expect(warnings[2]?.message).toContain("and 3 more (see run summary)");
});

const guideRow = (
  image: string,
  fixtures: readonly string[],
  overrides: Partial<GuideImageCheckRow> = {},
): GuideImageCheckRow => ({
  image,
  stock: false,
  fixtures,
  status: "present",
  listed: true,
  targetStatus: "found",
  age: { tag: image, rebuiltAtMs: now, verdict: "fresh", source: "hub-last-updated" },
  ...overrides,
});

test("renders guide-image findings, unreadable rows, and current rows", () => {
  const guide: GuideImageReport = {
    rows: [
      guideRow(
        "ghcr.io/perftools/xhgui:0.25",
        [
          "docs/guides/xhprof-xhgui/fixtures/xhprof-demo/.lando.yml",
          "docs/guides/evil|guide/fixtures/xhprof-demo/.lando.yml",
        ],
        {
          newer: "0.27",
          age: {
            tag: "ghcr.io/perftools/xhgui:0.25",
            rebuiltAtMs: now,
            verdict: "fresh",
            source: "registry-config-created",
          },
        },
      ),
      guideRow(
        "docker.io/library/gone:1",
        [
          "docs/guides/alpha/fixtures/a/.lando.yml",
          "docs/guides/beta/fixtures/b/.lando.yml",
          "docs/guides/gamma/fixtures/c/.lando.yml",
          "docs/guides/delta/fixtures/d/.lando.yml",
          "docs/guides/epsilon/fixtures/e/.lando.yml",
          "docs/guides/zeta/fixtures/f/.lando.yml",
        ],
        {
          status: "missing",
          listed: false,
          targetStatus: "not-found",
          newer: null,
          age: { tag: "docker.io/library/gone:1", verdict: "unknown", detail: "Docker Hub HTTP 404" },
        },
      ),
      guideRow("ghcr.io/example/down:2", ["docs/guides/evil|guide/fixtures/demo/.lando.yml"], {
        status: "unavailable",
        tagError: "HTTP 503",
        age: { tag: "ghcr.io/example/down:2", verdict: "unknown", detail: "registry manifest HTTP 503" },
      }),
      guideRow("docker.io/library/current:1", ["docs/guides/current/fixtures/app/.lando.yml"], {
        newer: null,
      }),
    ],
  };
  const markdown = formatCanarySummary([], now, {}, guide);

  expect(markdown).toContain("## Guide images\n");
  expect(markdown).toContain("### Actionable (2)\n\n| Image | Finding | Guides |");
  expect(markdown).toContain(
    "| `ghcr.io/perftools/xhgui:0.25` | `newer: 0.27` | `evil\\|guide`, `xhprof-xhgui` |",
  );
  expect(markdown).toContain(
    "| `docker.io/library/gone:1` | `missing` | `alpha`, `beta`, `delta`, `epsilon` (+2 more) |",
  );
  expect(markdown).toContain("### Not checked (1)");
  expect(markdown).toContain("| `ghcr.io/example/down:2` | `unavailable: HTTP 503` |");
  expect(markdown).toContain("<summary>Show 1 current guide images</summary>");
  expect(markdown).toContain("| `docker.io/library/current:1` | `fresh` | `current` |");
  expect(formatCanarySummary([], now, {}, emptyGuide)).toContain("### Actionable (0)\n\nNone.");
});

test("aggregates guide-image findings into one warning and reports lookup failures", () => {
  const guide: GuideImageReport = {
    rows: [
      guideRow("ghcr.io/perftools/xhgui:0.25", ["docs/guides/xhprof-xhgui/fixtures/app/.lando.yml"], {
        newer: "0.27",
      }),
      guideRow("docker.io/library/gone:1", ["docs/guides/demo/fixtures/app/.lando.yml"], {
        status: "missing",
        listed: false,
        newer: null,
      }),
      guideRow("ghcr.io/example/down:2", ["docs/guides/demo/fixtures/app/.lando.yml"], {
        status: "unavailable",
        tagError: "HTTP 503",
        age: { tag: "ghcr.io/example/down:2", verdict: "unknown", detail: "registry manifest HTTP 503" },
      }),
    ],
  };
  const warnings = formatCanaryWarnings([], {}, guide);
  expect(warnings.map(({ title }) => title)).toEqual(["Guide images"]);
  expect(warnings[0]?.message).toContain("2 actionable, 1 not checked");
  expect(warnings[0]?.message).toContain("ghcr.io/perftools/xhgui:0.25 (newer: 0.27)");
  expect(warnings[0]?.message).toContain("docker.io/library/gone:1 (missing)");
  expect(warnings[0]?.message).toContain("ghcr.io/example/down:2 (unavailable: HTTP 503)");

  const failed = formatCanaryWarnings([], {}, { rows: [], error: "inventory boom" });
  expect(failed).toEqual([{ title: "Guide image lookup", message: "inventory boom" }]);

  const summary = formatCanarySummary([], now, {}, { rows: [], error: "inventory boom" });
  expect(summary).toContain("## Guide images\n\nNot checked: `inventory boom`");
  expect(summary).toContain("## Stale (0)");
});

test("a total or partial upstream fetch failure prints Not checked instead of None", () => {
  const total = formatCanarySummary(
    [],
    now,
    {
      fetchError: "Failed to fetch redis: HTTP 503",
      failedProducts: ["redis"],
    },
    emptyGuide,
  );
  expect(total).toContain("## Newer upstream cycles\n\nNot checked: `Failed to fetch redis: HTTP 503`");
  expect(total).toContain(
    "## End-of-life and approaching EOL\n\nNot checked: `Failed to fetch redis: HTTP 503`",
  );
  expect(total).not.toContain("## Newer upstream cycles\n\nNone.");

  const partial = formatCanarySummary(
    [],
    now,
    {
      findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }],
      eolFindings: [],
      fetchError: "Failed to fetch postgresql: HTTP 503",
      failedProducts: ["postgresql"],
    },
    emptyGuide,
  );
  expect(partial).toContain("| `redis` | `7` | `8.12` | 2026-11-22 |");
  expect(partial).toContain("Not checked: `Failed to fetch postgresql: HTTP 503`");
  expect(partial).not.toContain("## Newer upstream cycles\n\nNone.");
});
