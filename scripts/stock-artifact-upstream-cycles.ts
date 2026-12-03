import { Schema } from "effect";
import { serviceTypes as bundledServiceTypes } from "../plugins/service-lando/src/index.ts";

/**
 * endoflife.date product slugs for stock service catalogs. Kept here so ServiceType
 * and plugin catalogs do not grow a product-feed field. node, xdebug, and tomcat are
 * omitted: they have their own bump workflows.
 */
export const STOCK_ARTIFACT_UPSTREAM_PRODUCTS = {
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
} as const;

export const STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS = ["node", "xdebug", "tomcat"] as const;

export const upstreamCycleApiUrl = (product: string): string =>
  `https://endoflife.date/api/${encodeURIComponent(product)}.json`;

const REQUEST_TIMEOUT_MS = 8_000;

const EndOfLifeCycle = Schema.Struct({
  cycle: Schema.String,
  releaseDate: Schema.String,
  eol: Schema.Union([Schema.Boolean, Schema.String]),
  lts: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.String])),
});
type EndOfLifeCycle = typeof EndOfLifeCycle.Type;
const asCycles = Schema.decodeUnknownOption(Schema.Array(EndOfLifeCycle));

export type CatalogedServiceType = {
  readonly versions?: readonly string[];
};

export type UpstreamCycleFinding = {
  readonly service: string;
  readonly catalogMax: string;
  readonly cycle: string;
  readonly releaseDate: string;
};

export type UpstreamCycleReport = {
  readonly findings: readonly UpstreamCycleFinding[];
  readonly fetchError?: string;
  readonly failedProducts?: readonly string[];
};

export type UpstreamCycleLookupOptions = {
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly serviceTypes?: ReadonlyMap<string, CatalogedServiceType>;
};

type VersionParts = readonly number[];

const parseVersion = (value: string): VersionParts | undefined => {
  const parts = value.split(".");
  if (parts.length === 0 || parts.some((part) => !/^\d+$/u.test(part))) return undefined;
  return parts.map((part) => Number(part));
};

const compareVersions = (left: VersionParts, right: VersionParts): number => {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
};

const takeDepth = (parts: VersionParts, depth: number): VersionParts => parts.slice(0, depth);

const formatVersion = (parts: VersionParts): string => parts.join(".");

const catalogVersions = (
  versions: readonly string[],
): { readonly depth: number; readonly max: VersionParts } | undefined => {
  let depth = 0;
  let max: VersionParts | undefined;
  for (const version of versions) {
    const parts = parseVersion(version);
    if (parts === undefined) continue;
    if (parts.length > depth) depth = parts.length;
    if (max === undefined || compareVersions(parts, max) > 0) max = parts;
  }
  return max === undefined || depth === 0 ? undefined : { depth, max };
};

const isLtsCycle = (lts: boolean | string | undefined): boolean => lts === true || typeof lts === "string";

const isEolCycle = (eol: boolean | string, nowMs: number): boolean => {
  if (eol === true) return true;
  if (eol === false) return false;
  const eolMs = Date.parse(`${eol}T00:00:00Z`);
  return !Number.isFinite(eolMs) || nowMs >= eolMs;
};

type SelectedCycle = {
  readonly cycle: string;
  readonly releaseDate: string;
  readonly parts: VersionParts;
};

export const selectNewerUpstreamCycles = (
  versions: readonly string[],
  cycles: readonly EndOfLifeCycle[],
  nowMs: number,
): { readonly catalogMax: string; readonly newer: readonly Omit<SelectedCycle, "parts">[] } | undefined => {
  const catalog = catalogVersions(versions);
  if (catalog === undefined) return undefined;
  const preferLts = cycles.some((cycle) => isLtsCycle(cycle.lts));
  const selected = new Map<string, SelectedCycle>();
  for (const cycle of cycles) {
    if (preferLts && !isLtsCycle(cycle.lts)) continue;
    if (isEolCycle(cycle.eol, nowMs)) continue;
    const parts = parseVersion(cycle.cycle);
    if (parts === undefined) continue;
    if (compareVersions(takeDepth(parts, catalog.depth), takeDepth(catalog.max, catalog.depth)) <= 0)
      continue;
    const key = formatVersion(takeDepth(parts, preferLts ? catalog.depth : 1));
    const current = selected.get(key);
    if (current !== undefined && compareVersions(parts, current.parts) <= 0) continue;
    selected.set(key, { cycle: cycle.cycle, releaseDate: cycle.releaseDate, parts });
  }
  return {
    catalogMax: formatVersion(catalog.max),
    newer: [...selected.values()]
      .sort((left, right) => compareVersions(left.parts, right.parts))
      .map(({ cycle, releaseDate }) => ({ cycle, releaseDate })),
  };
};

const excluded = new Set<string>(STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS);

const catalogedServices = (
  types: ReadonlyMap<string, CatalogedServiceType>,
): readonly {
  readonly service: string;
  readonly product: string;
  readonly versions: readonly string[];
}[] => {
  const rows: { readonly service: string; readonly product: string; readonly versions: readonly string[] }[] =
    [];
  for (const [service, product] of Object.entries(STOCK_ARTIFACT_UPSTREAM_PRODUCTS)) {
    if (excluded.has(service)) continue;
    const versions = types.get(service)?.versions;
    if (versions === undefined || versions.length === 0) continue;
    rows.push({ service, product, versions });
  }
  return rows;
};

const fetchProductCycles = async (
  product: string,
  fetchJson: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<{
  readonly product: string;
  readonly cycles?: readonly EndOfLifeCycle[];
  readonly error?: string;
}> => {
  const url = upstreamCycleApiUrl(product);
  try {
    const response = await fetchJson(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) return { product, error: `HTTP ${response.status}` };
    const decoded = asCycles(await response.json().catch(() => undefined));
    if (decoded._tag !== "Some") return { product, error: "invalid payload" };
    return { product, cycles: decoded.value };
  } catch (error) {
    return { product, error: error instanceof Error ? error.message : String(error) };
  }
};

export const collectStockArtifactUpstreamCycles = async (
  options: UpstreamCycleLookupOptions = {},
): Promise<UpstreamCycleReport> => {
  const types = options.serviceTypes ?? bundledServiceTypes;
  const nowMs = (options.now ?? Date.now)();
  const fetchJson = options.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const services = catalogedServices(types);
  const products = [...new Set(services.map(({ product }) => product))].sort();
  const feeds = new Map<string, readonly EndOfLifeCycle[]>();
  const failures: string[] = [];
  const failedProducts: string[] = [];
  const fetched = await Promise.all(products.map((product) => fetchProductCycles(product, fetchJson)));
  for (const result of fetched) {
    if (result.cycles !== undefined) feeds.set(result.product, result.cycles);
    if (result.error !== undefined) {
      failures.push(`${result.product}: ${result.error}`);
      failedProducts.push(result.product);
    }
  }
  const findings: UpstreamCycleFinding[] = [];
  for (const { service, product, versions } of services) {
    const cycles = feeds.get(product);
    if (cycles === undefined) continue;
    const selected = selectNewerUpstreamCycles(versions, cycles, nowMs);
    if (selected === undefined) continue;
    for (const row of selected.newer) {
      findings.push({
        service,
        catalogMax: selected.catalogMax,
        cycle: row.cycle,
        releaseDate: row.releaseDate,
      });
    }
  }
  findings.sort((left, right) => {
    const byService = left.service.localeCompare(right.service);
    return byService === 0 ? left.cycle.localeCompare(right.cycle, undefined, { numeric: true }) : byService;
  });
  return failures.length === 0
    ? { findings }
    : { findings, failedProducts, fetchError: `Failed to fetch ${failures.join("; ")}` };
};
