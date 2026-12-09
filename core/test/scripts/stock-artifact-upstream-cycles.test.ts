import { expect, test } from "bun:test";
import { serviceTypes } from "@lando/service-lando";
import { formatCanarySummary, loadNewerUpstreamCycles } from "../../../scripts/stock-artifact-age-canary.ts";
import { STOCK_DEFAULT_SERVICE_IMAGES } from "../../../scripts/stock-artifact-inventory.ts";
import {
  STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS,
  STOCK_ARTIFACT_UPSTREAM_PRODUCTS,
  collectStockArtifactUpstreamCycles,
  extractImageTagVersion,
  resolveServiceCatalogVersions,
  selectNewerUpstreamCycles,
  upstreamCycleApiUrl,
} from "../../../scripts/stock-artifact-upstream-cycles.ts";

const now = Date.parse("2026-12-03T00:00:00Z");
const noSleep = async () => undefined;

const cycle = (
  value: string,
  options: {
    readonly releaseDate?: string | null;
    readonly eol?: boolean | string | null;
    readonly lts?: boolean | string | null;
  } = {},
) => ({
  cycle: value,
  releaseDate: options.releaseDate === undefined ? "2026-01-01" : options.releaseDate,
  eol: options.eol === undefined ? false : options.eol,
  ...(options.lts === undefined ? {} : { lts: options.lts }),
});

test("maps stock services to endoflife.date slugs without dead entries or ServiceType fields", () => {
  const excluded = new Set<string>(STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS);
  const documentedUnmappedVersioned = new Set(["adminer", "mssql"]);

  for (const id of STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS) {
    expect(id in STOCK_ARTIFACT_UPSTREAM_PRODUCTS).toBe(false);
  }
  for (const service of Object.keys(STOCK_ARTIFACT_UPSTREAM_PRODUCTS)) {
    const versions = resolveServiceCatalogVersions(service, serviceTypes, STOCK_DEFAULT_SERVICE_IMAGES);
    expect({ service, versions }).not.toEqual({ service, versions: undefined });
    expect(selectNewerUpstreamCycles(versions ?? [], [], now)).toBeDefined();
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
  expect(extractImageTagVersion(`valkey/valkey:8@sha256:${"0".repeat(64)}`)).toBe("8");
  expect(extractImageTagVersion("localhost:5000/valkey")).toBeUndefined();
  expect(extractImageTagVersion("phpmyadmin:latest")).toBeUndefined();
  expect(extractImageTagVersion("example:8rc1")).toBeUndefined();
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
          cycle("1.26", { releaseDate: "2026-02-10" }),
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
  expect(report.findings).toEqual([
    { service: "go", catalogMax: "1.23", cycle: "1.27", releaseDate: "2026-08-19" },
    { service: "postgres", catalogMax: "18", cycle: "19", releaseDate: "2026-11-19" },
    { service: "traefik", catalogMax: "3.8", cycle: "3.9", releaseDate: "unknown" },
    { service: "valkey", catalogMax: "8", cycle: "9.2", releaseDate: "2026-11-19" },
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
    fetchError: "clock unavailable",
  });
});

test("the canary summary lists newer upstream cycles and sanitizes table cells", () => {
  const markdown = formatCanarySummary(
    [{ tag: "redis:7", verdict: "fresh", rebuiltAtMs: now, source: "hub-last-updated" }],
    now,
    {
      findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22|extra\nline" }],
    },
  );
  expect(markdown).toContain("## Newer upstream cycles");
  expect(markdown).toContain("| `redis` | `7` | `8.12` | 2026-11-22\\|extra line |");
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

test("a partial upstream fetch failure lists findings and the failure reason", () => {
  const markdown = formatCanarySummary([], now, {
    findings: [{ service: "redis", catalogMax: "7", cycle: "8.12", releaseDate: "2026-11-22" }],
    fetchError: "Failed to fetch postgresql: HTTP 503",
    failedProducts: ["postgresql"],
  });
  expect(markdown).toContain("| `redis` | `7` | `8.12` | 2026-11-22 |");
  expect(markdown).toContain("Not checked: Failed to fetch postgresql: HTTP 503");
  expect(markdown).not.toContain("## Newer upstream cycles\n\nNone.");
});
