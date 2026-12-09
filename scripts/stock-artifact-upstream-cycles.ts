import { Schema } from "effect";

/**
 * endoflife.date product slugs for stock services. Kept here so ServiceType and
 * plugin catalogs do not grow a product-feed field.
 *
 * Excluded (own bump workflows): node, tomcat, xdebug.
 * Omitted (feed semantics or availability):
 * - mssql: endoflife.date mssqlserver cycles use internal engine numbers (15.0/16.0/17.0), not years.
 * - nginx: endoflife.date does not mark even-minor stable releases as LTS, so mainline odd minors would warn.
 * - adminer, localstack, mailhog, mailpit, minio: no endoflife.date product feed.
 */
export const STOCK_ARTIFACT_UPSTREAM_PRODUCTS = {
  apache: "apache-http-server",
  dotnet: "dotnet",
  elasticsearch: "elasticsearch",
  go: "go",
  mariadb: "mariadb",
  meilisearch: "meilisearch",
  memcached: "memcached",
  mongodb: "mongodb",
  mysql: "mysql",
  opensearch: "opensearch",
  php: "php",
  phpmyadmin: "phpmyadmin",
  postgres: "postgresql",
  python: "python",
  rabbitmq: "rabbitmq",
  redis: "redis",
  ruby: "ruby",
  solr: "solr",
  "static:caddy": "caddy",
  traefik: "traefik",
  valkey: "valkey",
  varnish: "varnish",
} as const;

export const STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS = ["node", "xdebug", "tomcat"] as const;

export const upstreamCycleApiUrl = (product: string): string =>
  `https://endoflife.date/api/${encodeURIComponent(product)}.json`;

const REQUEST_TIMEOUT_MS = 8_000;
const LOOKUP_DEADLINE_MS = 60_000;
const MAX_CONCURRENT_FETCHES = 6;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;

const EndOfLifeCycle = Schema.Struct({
  cycle: Schema.String,
  releaseDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  eol: Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String])),
  lts: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String]))),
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
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly serviceTypes?: ReadonlyMap<string, CatalogedServiceType>;
  readonly defaultImages?: Readonly<Record<string, string>>;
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

export const extractImageTagVersion = (ref: string): string | undefined => {
  const withoutDigest = ref.split("@")[0] ?? ref;
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  if (colon <= slash) return undefined;
  const tag = withoutDigest.slice(colon + 1);
  return /^v?(\d+(?:\.\d+)*)(?:$|-)/u.exec(tag)?.[1];
};

const parseUtcDateMs = (value: string): number | undefined => {
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const ms = Date.UTC(year, month - 1, day);
    const parsed = new Date(ms);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return undefined;
    }
    return ms;
  }
  if (!value.includes("T")) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
};

const formatReleaseDate = (releaseDate: string | null | undefined): string => {
  if (typeof releaseDate !== "string") return "unknown";
  const trimmed = releaseDate.trim();
  if (trimmed === "") return "unknown";
  const parsedMs = parseUtcDateMs(trimmed);
  if (parsedMs !== undefined) return new Date(parsedMs).toISOString().slice(0, 10);
  const sanitized = trimmed.replaceAll(/[\r\n|`]+/gu, " ").trim();
  return sanitized === "" ? "unknown" : sanitized;
};

const catalogVersions = (
  versions: readonly string[],
): { readonly depth: number; readonly max: VersionParts } | undefined => {
  let max: VersionParts | undefined;
  for (const version of versions) {
    const parts = parseVersion(version);
    if (parts === undefined) continue;
    if (max === undefined) {
      max = parts;
      continue;
    }
    const comparison = compareVersions(parts, max);
    // Keep the broader pin when two catalog versions are numerically equal (e.g. "8" vs "8.0").
    if (comparison > 0 || (comparison === 0 && parts.length < max.length)) {
      max = parts;
    }
  }
  return max === undefined ? undefined : { depth: max.length, max };
};

const isLtsCycle = (lts: boolean | string | null | undefined, nowMs: number): boolean => {
  if (lts === true) return true;
  if (typeof lts !== "string") return false;
  const ltsMs = parseUtcDateMs(lts);
  return ltsMs !== undefined && nowMs >= ltsMs;
};

const isEolCycle = (eol: boolean | string | null | undefined, nowMs: number): boolean => {
  if (eol === true) return true;
  if (eol === false || eol === null || eol === undefined) return false;
  const eolMs = parseUtcDateMs(eol);
  return eolMs === undefined || nowMs >= eolMs;
};

const isUnreleasedCycle = (releaseDate: string | null | undefined, nowMs: number): boolean => {
  if (typeof releaseDate !== "string") return false;
  const releasedMs = parseUtcDateMs(releaseDate);
  return releasedMs !== undefined && releasedMs > nowMs;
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
  const active = cycles.flatMap((cycle) => {
    if (isEolCycle(cycle.eol, nowMs) || isUnreleasedCycle(cycle.releaseDate, nowMs)) return [];
    const parts = parseVersion(cycle.cycle);
    return parts === undefined ? [] : [{ cycle, parts }];
  });
  // Only prefer LTS when an active LTS cycle still exists at or above the catalog max,
  // so legacy LTS branches (such as phpMyAdmin 4.9) do not hide newer non-LTS majors.
  const preferLts = active.some(
    ({ cycle, parts }) =>
      isLtsCycle(cycle.lts, nowMs) && compareVersions(takeDepth(parts, catalog.depth), catalog.max) >= 0,
  );
  const selected = new Map<string, SelectedCycle>();
  for (const { cycle, parts } of active) {
    if (preferLts && !isLtsCycle(cycle.lts, nowMs)) continue;
    if (compareVersions(takeDepth(parts, catalog.depth), catalog.max) <= 0) continue;
    const key = formatVersion(takeDepth(parts, preferLts ? catalog.depth : 1));
    const current = selected.get(key);
    if (current !== undefined && compareVersions(parts, current.parts) <= 0) continue;
    selected.set(key, {
      cycle: cycle.cycle,
      releaseDate: formatReleaseDate(cycle.releaseDate),
      parts,
    });
  }
  return {
    catalogMax: formatVersion(catalog.max),
    newer: [...selected.values()]
      .sort((left, right) => compareVersions(left.parts, right.parts))
      .map(({ cycle, releaseDate }) => ({ cycle, releaseDate })),
  };
};

const excluded = new Set<string>(STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS);

export const resolveServiceCatalogVersions = (
  service: string,
  types: ReadonlyMap<string, CatalogedServiceType>,
  defaultImages: Readonly<Record<string, string>> = {},
): readonly string[] | undefined => {
  const direct = types.get(service)?.versions;
  if (direct !== undefined && direct.length > 0) return direct;
  const prefix = `${service}:`;
  const prefixed = new Set<string>();
  for (const [id, entry] of types.entries()) {
    if (!id.startsWith(prefix) || entry.versions === undefined) continue;
    for (const version of entry.versions) prefixed.add(version);
  }
  if (prefixed.size > 0) return [...prefixed];
  const defaultImage = defaultImages[service];
  const tagVersion = defaultImage === undefined ? undefined : extractImageTagVersion(defaultImage);
  return tagVersion === undefined ? undefined : [tagVersion];
};

const catalogedServices = (
  types: ReadonlyMap<string, CatalogedServiceType>,
  defaultImages: Readonly<Record<string, string>>,
): readonly {
  readonly service: string;
  readonly product: string;
  readonly versions: readonly string[];
}[] => {
  const rows: { readonly service: string; readonly product: string; readonly versions: readonly string[] }[] =
    [];
  for (const [service, product] of Object.entries(STOCK_ARTIFACT_UPSTREAM_PRODUCTS)) {
    if (excluded.has(service)) continue;
    const versions = resolveServiceCatalogVersions(service, types, defaultImages);
    if (versions === undefined || versions.length === 0) continue;
    rows.push({ service, product, versions });
  }
  return rows;
};

type FetchResult = {
  readonly product: string;
  readonly cycles?: readonly EndOfLifeCycle[];
  readonly error?: string;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const retryDelayMs = (retryAfter: string | null): number =>
  retryAfter !== null && /^\d+$/u.test(retryAfter) ? Math.min(Number(retryAfter) * 1_000, 60_000) : 1_000;

const fetchProductCycles = async (
  product: string,
  fetchJson: (url: string, init?: RequestInit) => Promise<Response>,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
  deadline: number,
): Promise<FetchResult> => {
  const url = upstreamCycleApiUrl(product);
  let lastError = "lookup budget exhausted";
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) return { product, error: "lookup budget exhausted" };
    let delayMs = 1_000;
    try {
      const response = await fetchJson(url, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
      });
      if (response.ok) {
        const body = await response.text();
        const decoded = asCycles(parseJson(body));
        if (decoded._tag !== "Some") return { product, error: "invalid payload" };
        return { product, cycles: decoded.value };
      }
      lastError = `HTTP ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      delayMs = retryDelayMs(response.headers.get("retry-after"));
      if (response.body) await response.body.cancel().catch(() => undefined);
      if (!retryable) return { product, error: lastError };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt === 1) return { product, error: lastError };
    const budgetLeft = deadline - now();
    if (budgetLeft <= 0) return { product, error: "lookup budget exhausted" };
    await sleep(Math.max(0, Math.min(delayMs, budgetLeft)));
  }
  return { product, error: lastError };
};

const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<readonly R[]> => {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const run = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      if (item !== undefined) results[index] = await worker(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
};

export const collectStockArtifactUpstreamCycles = async (
  options: UpstreamCycleLookupOptions = {},
): Promise<UpstreamCycleReport> => {
  const types = options.serviceTypes ?? (await import("../plugins/service-lando/src/index.ts")).serviceTypes;
  const defaultImages =
    options.defaultImages ??
    (options.serviceTypes === undefined
      ? (await import("./stock-artifact-inventory.ts")).STOCK_DEFAULT_SERVICE_IMAGES
      : {});
  const now = options.now ?? Date.now;
  const nowMs = now();
  const deadline = options.deadlineMs ?? nowMs + LOOKUP_DEADLINE_MS;
  const sleep = options.sleep ?? Bun.sleep;
  const fetchJson = options.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const services = catalogedServices(types, defaultImages);
  const products = [...new Set(services.map(({ product }) => product))].sort();
  const feeds = new Map<string, readonly EndOfLifeCycle[]>();
  const failures: string[] = [];
  const failedProducts: string[] = [];
  const fetched = await mapWithConcurrency(products, MAX_CONCURRENT_FETCHES, (product) =>
    fetchProductCycles(product, fetchJson, sleep, now, deadline),
  );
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
    if (left.service !== right.service) return left.service < right.service ? -1 : 1;
    const leftParts = parseVersion(left.cycle);
    const rightParts = parseVersion(right.cycle);
    if (leftParts !== undefined && rightParts !== undefined) {
      return compareVersions(leftParts, rightParts);
    }
    return left.cycle < right.cycle ? -1 : left.cycle > right.cycle ? 1 : 0;
  });
  return failures.length === 0
    ? { findings }
    : { findings, failedProducts, fetchError: `Failed to fetch ${failures.join("; ")}` };
};
