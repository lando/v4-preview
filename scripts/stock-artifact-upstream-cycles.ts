import { Schema } from "effect";
import { type MaintenanceFetch, fetchWithRetry, parseJsonSafe } from "./_maintenance-http.ts";
import { DAY_MS } from "./stock-artifact-registry.ts";

/**
 * endoflife.date product slugs for stock services. Kept here so ServiceType and
 * plugin catalogs do not grow a product-feed field.
 *
 * Excluded (own bump workflows): node, tomcat, xdebug.
 * Omitted (no endoflife.date product feed): adminer, localstack, mailhog, mailpit, minio.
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
  mssql: "mssqlserver",
  mysql: "mysql",
  nginx: "nginx",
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
export const EOL_APPROACHING_DAYS = 90;

export const upstreamCycleApiUrl = (product: string): string =>
  `https://endoflife.date/api/${encodeURIComponent(product)}.json`;

const REQUEST_TIMEOUT_MS = 8_000;
const LOOKUP_DEADLINE_MS = 60_000;
const MAX_CONCURRENT_FETCHES = 6;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;
const MSSQL_YEAR = /^(\d{4})(?:\s|$)/u;

const EndOfLifeCycle = Schema.Struct({
  cycle: Schema.String,
  releaseLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  releaseDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  eol: Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String])),
  lts: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Boolean, Schema.String]))),
});
export type EndOfLifeCycle = typeof EndOfLifeCycle.Type;
const asCycles = Schema.decodeUnknownOption(Schema.Array(EndOfLifeCycle));

export type CatalogedServiceType = {
  readonly versions?: readonly string[];
  readonly artifacts?: Readonly<Record<string, string>>;
};

export type CatalogVersionPin = {
  readonly catalog: string;
  readonly version: string;
};

export type UpstreamCycleFinding = {
  readonly service: string;
  readonly catalogMax: string;
  readonly cycle: string;
  readonly releaseDate: string;
};

export type CatalogEolFinding = {
  readonly service: string;
  readonly version: string;
  readonly status: "eol" | "approaching";
  readonly eolDate: string;
  readonly daysUntilEol?: number;
  readonly allVersionsEol: boolean;
};

export type UpstreamCycleReport = {
  readonly findings: readonly UpstreamCycleFinding[];
  readonly eolFindings: readonly CatalogEolFinding[];
  readonly checkedProducts?: number;
  readonly fetchError?: string;
  readonly failedProducts?: readonly string[];
};

export type UpstreamCycleLookupOptions = {
  readonly fetch?: MaintenanceFetch;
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

export const formatCatalogPin = (pin: CatalogVersionPin): string =>
  pin.version === pin.catalog ? pin.catalog : `${pin.catalog} (${pin.version})`;

export const extractImageTagVersion = (ref: string): string | undefined => {
  const withoutDigest = ref.split("@")[0] ?? ref;
  const slash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.lastIndexOf(":");
  if (colon <= slash) return undefined;
  const tag = withoutDigest.slice(colon + 1);
  return /^v?(\d+(?:\.\d+)*)(?:$|-)/u.exec(tag)?.[1];
};

const parseUtcDateBounds = (
  value: string,
): { readonly startMs: number; readonly expiryMs: number } | undefined => {
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly !== null) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const startMs = Date.UTC(year, month - 1, day);
    const parsed = new Date(startMs);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return undefined;
    }
    // Date-only EOL/support dates remain valid through the end of that UTC calendar day.
    return { startMs, expiryMs: startMs + DAY_MS };
  }
  if (!value.includes("T")) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? { startMs: ms, expiryMs: ms } : undefined;
};

const parseUtcDateMs = (value: string): number | undefined => parseUtcDateBounds(value)?.startMs;

const formatUtcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const formatReleaseDate = (releaseDate: string | null | undefined): string => {
  if (typeof releaseDate !== "string") return "unknown";
  const trimmed = releaseDate.trim();
  if (trimmed === "") return "unknown";
  const parsedMs = parseUtcDateMs(trimmed);
  if (parsedMs !== undefined) return formatUtcDate(parsedMs);
  const sanitized = trimmed.replaceAll(/[\r\n|`]+/gu, " ").trim();
  return sanitized === "" ? "unknown" : sanitized;
};

const normalizePins = (
  input: readonly (string | CatalogVersionPin)[],
): readonly (CatalogVersionPin & { readonly parts: VersionParts })[] => {
  const pins: (CatalogVersionPin & { readonly parts: VersionParts })[] = [];
  for (const item of input) {
    const pin = typeof item === "string" ? { catalog: item, version: item } : item;
    const parts = parseVersion(pin.version);
    if (parts !== undefined) pins.push({ ...pin, parts });
  }
  return pins;
};

const catalogMaxPin = (
  pins: readonly (CatalogVersionPin & { readonly parts: VersionParts })[],
): { readonly depth: number; readonly max: VersionParts; readonly label: string } | undefined => {
  let best: (CatalogVersionPin & { readonly parts: VersionParts }) | undefined;
  for (const pin of pins) {
    if (best === undefined) {
      best = pin;
      continue;
    }
    const comparison = compareVersions(pin.parts, best.parts);
    // Keep the broader pin when two catalog versions are numerically equal (e.g. "8" vs "8.0").
    if (comparison > 0 || (comparison === 0 && pin.parts.length < best.parts.length)) {
      best = pin;
    }
  }
  if (best === undefined) return undefined;
  const formattedVersion = formatVersion(best.parts);
  const label =
    best.version === best.catalog
      ? formattedVersion
      : formatCatalogPin({ ...best, version: formattedVersion });
  return { depth: best.parts.length, max: best.parts, label };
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
  const bounds = parseUtcDateBounds(eol);
  return bounds === undefined || nowMs >= bounds.expiryMs;
};

const isUnreleasedCycle = (releaseDate: string | null | undefined, nowMs: number): boolean => {
  if (typeof releaseDate !== "string") return false;
  const releasedMs = parseUtcDateMs(releaseDate);
  return releasedMs !== undefined && releasedMs > nowMs;
};

/**
 * Adapts product feeds whose upstream release model needs a narrow translation:
 * - nginx: keep even-minor stable branches (odd minors are mainline, not marked via `lts`).
 * - mssql: map top-level SQL Server engine cycles (`15.0`/`16.0`/`17.0`) to their 4-digit year labels.
 */
export const normalizeProductCycles = (
  service: string,
  cycles: readonly EndOfLifeCycle[],
): readonly EndOfLifeCycle[] => {
  if (service === "nginx") {
    return cycles.filter((cycle) => {
      const parts = parseVersion(cycle.cycle);
      return parts !== undefined && (parts[1] ?? 0) % 2 === 0;
    });
  }
  if (service === "mssql") {
    const normalized: EndOfLifeCycle[] = [];
    for (const cycle of cycles) {
      if (/sp\d/iu.test(cycle.cycle)) continue;
      const label = cycle.releaseLabel?.trim() ?? "";
      if (/\bSP\d+\b/iu.test(label)) continue;
      const year = MSSQL_YEAR.exec(label)?.[1];
      if (year === undefined) continue;
      normalized.push({ ...cycle, cycle: year });
    }
    return normalized;
  }
  return cycles;
};

type SelectedCycle = {
  readonly cycle: string;
  readonly releaseDate: string;
  readonly parts: VersionParts;
};

export const selectNewerUpstreamCycles = (
  versions: readonly (string | CatalogVersionPin)[],
  cycles: readonly EndOfLifeCycle[],
  nowMs: number,
): { readonly catalogMax: string; readonly newer: readonly Omit<SelectedCycle, "parts">[] } | undefined => {
  const catalog = catalogMaxPin(normalizePins(versions));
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
    catalogMax: catalog.label,
    newer: [...selected.values()]
      .sort((left, right) => compareVersions(left.parts, right.parts))
      .map(({ cycle, releaseDate }) => ({ cycle, releaseDate })),
  };
};

export const assessCatalogEol = (
  service: string,
  versions: readonly (string | CatalogVersionPin)[],
  cycles: readonly EndOfLifeCycle[],
  nowMs: number,
  approachingDays = EOL_APPROACHING_DAYS,
): readonly CatalogEolFinding[] => {
  const pins = normalizePins(versions);
  if (pins.length === 0) return [];
  const parsedCycles = cycles.flatMap((cycle) => {
    const parts = parseVersion(cycle.cycle);
    return parts === undefined ? [] : [{ cycle, parts }];
  });
  const approachingWindowMs = approachingDays * DAY_MS;
  const raw: {
    readonly version: string;
    readonly parts: VersionParts;
    readonly status: "eol" | "approaching";
    readonly eolDate: string;
    readonly daysUntilEol?: number;
  }[] = [];
  let eolCount = 0;

  for (const pin of pins) {
    const matching = parsedCycles.filter(({ parts }) => {
      const depth = Math.min(pin.parts.length, parts.length);
      return compareVersions(takeDepth(parts, depth), takeDepth(pin.parts, depth)) === 0;
    });
    if (matching.length === 0) continue;
    if (matching.some(({ cycle }) => cycle.eol === false || cycle.eol === null || cycle.eol === undefined)) {
      continue;
    }
    let maxBounds: { readonly startMs: number; readonly expiryMs: number } | undefined;
    let hasBooleanEol = false;
    for (const { cycle } of matching) {
      if (cycle.eol === true) {
        hasBooleanEol = true;
        continue;
      }
      if (typeof cycle.eol === "string") {
        const bounds = parseUtcDateBounds(cycle.eol);
        if (bounds !== undefined && (maxBounds === undefined || bounds.expiryMs > maxBounds.expiryMs)) {
          maxBounds = bounds;
        }
      }
    }
    if (maxBounds !== undefined) {
      if (nowMs >= maxBounds.expiryMs) {
        eolCount++;
        raw.push({
          version: formatCatalogPin(pin),
          parts: pin.parts,
          status: "eol",
          eolDate: formatUtcDate(maxBounds.startMs),
        });
      } else if (maxBounds.startMs - nowMs <= approachingWindowMs) {
        raw.push({
          version: formatCatalogPin(pin),
          parts: pin.parts,
          status: "approaching",
          eolDate: formatUtcDate(maxBounds.startMs),
          daysUntilEol: Math.max(0, Math.ceil((maxBounds.startMs - nowMs) / DAY_MS)),
        });
      }
    } else if (hasBooleanEol) {
      eolCount++;
      raw.push({
        version: formatCatalogPin(pin),
        parts: pin.parts,
        status: "eol",
        eolDate: "yes",
      });
    }
  }

  const allVersionsEol = eolCount > 0 && eolCount === pins.length;
  return raw
    .sort((left, right) => {
      if (left.status !== right.status) return left.status === "eol" ? -1 : 1;
      return compareVersions(left.parts, right.parts);
    })
    .map(({ version, status, eolDate, daysUntilEol }) => ({
      service,
      version,
      status,
      eolDate,
      ...(daysUntilEol === undefined ? {} : { daysUntilEol }),
      allVersionsEol: status === "eol" && allVersionsEol,
    }));
};

const excluded = new Set<string>(STOCK_ARTIFACT_UPSTREAM_EXCLUSIONS);

const refineCatalogPin = (
  catalog: string,
  artifacts?: Readonly<Record<string, string>>,
): CatalogVersionPin => {
  const catalogParts = parseVersion(catalog);
  const artifactRef = artifacts?.[catalog];
  if (catalogParts === undefined || artifactRef === undefined) return { catalog, version: catalog };
  const tagVersion = extractImageTagVersion(artifactRef);
  const tagParts = tagVersion === undefined ? undefined : parseVersion(tagVersion);
  if (
    tagVersion !== undefined &&
    tagParts !== undefined &&
    tagParts.length > catalogParts.length &&
    compareVersions(takeDepth(tagParts, catalogParts.length), catalogParts) === 0
  ) {
    return { catalog, version: tagVersion };
  }
  return { catalog, version: catalog };
};

export const resolveServiceCatalogPins = (
  service: string,
  types: ReadonlyMap<string, CatalogedServiceType>,
  defaultImages: Readonly<Record<string, string>> = {},
): readonly CatalogVersionPin[] | undefined => {
  const direct = types.get(service);
  if (direct?.versions !== undefined && direct.versions.length > 0) {
    return direct.versions.map((catalog) => refineCatalogPin(catalog, direct.artifacts));
  }
  const prefix = `${service}:`;
  const prefixed = new Map<string, CatalogVersionPin>();
  for (const [id, entry] of types.entries()) {
    if (!id.startsWith(prefix) || entry.versions === undefined) continue;
    for (const catalog of entry.versions) {
      if (!prefixed.has(catalog)) prefixed.set(catalog, refineCatalogPin(catalog, entry.artifacts));
    }
  }
  if (prefixed.size > 0) return [...prefixed.values()];
  const defaultImage = defaultImages[service];
  const tagVersion = defaultImage === undefined ? undefined : extractImageTagVersion(defaultImage);
  return tagVersion === undefined ? undefined : [{ catalog: tagVersion, version: tagVersion }];
};

export const resolveServiceCatalogVersions = (
  service: string,
  types: ReadonlyMap<string, CatalogedServiceType>,
  defaultImages: Readonly<Record<string, string>> = {},
): readonly string[] | undefined =>
  resolveServiceCatalogPins(service, types, defaultImages)?.map(({ version }) => version);

const catalogedServices = (
  types: ReadonlyMap<string, CatalogedServiceType>,
  defaultImages: Readonly<Record<string, string>>,
): readonly {
  readonly service: string;
  readonly product: string;
  readonly pins: readonly CatalogVersionPin[];
}[] => {
  const rows: {
    readonly service: string;
    readonly product: string;
    readonly pins: readonly CatalogVersionPin[];
  }[] = [];
  for (const [service, product] of Object.entries(STOCK_ARTIFACT_UPSTREAM_PRODUCTS)) {
    if (excluded.has(service)) continue;
    const pins = resolveServiceCatalogPins(service, types, defaultImages);
    if (pins === undefined || pins.length === 0) continue;
    rows.push({ service, product, pins });
  }
  return rows;
};

type FetchResult = {
  readonly product: string;
  readonly cycles?: readonly EndOfLifeCycle[];
  readonly error?: string;
};

const fetchProductCycles = async (
  product: string,
  fetchJson: MaintenanceFetch,
  sleep: (ms: number) => Promise<void>,
  now: () => number,
  deadlineMs: number,
): Promise<FetchResult> => {
  const result = await fetchWithRetry(upstreamCycleApiUrl(product), {
    fetch: fetchJson,
    sleep,
    now,
    deadlineMs,
    timeoutMs: REQUEST_TIMEOUT_MS,
    headers: { Accept: "application/json" },
    redirect: "error",
    readBody: "text",
  });
  if (!result.ok) return { product, error: result.error };
  const decoded = asCycles(parseJsonSafe(result.text ?? ""));
  if (decoded._tag !== "Some") return { product, error: "invalid payload" };
  return { product, cycles: decoded.value };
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
  const deadlineMs = options.deadlineMs ?? nowMs + LOOKUP_DEADLINE_MS;
  const sleep = options.sleep ?? Bun.sleep;
  const fetchJson: MaintenanceFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const services = catalogedServices(types, defaultImages);
  const products = [...new Set(services.map(({ product }) => product))].sort();
  const feeds = new Map<string, readonly EndOfLifeCycle[]>();
  const failures: string[] = [];
  const failedProducts: string[] = [];
  const fetched = await mapWithConcurrency(products, MAX_CONCURRENT_FETCHES, (product) =>
    fetchProductCycles(product, fetchJson, sleep, now, deadlineMs),
  );
  for (const result of fetched) {
    if (result.cycles !== undefined) feeds.set(result.product, result.cycles);
    if (result.error !== undefined) {
      failures.push(`${result.product}: ${result.error}`);
      failedProducts.push(result.product);
    }
  }
  const findings: UpstreamCycleFinding[] = [];
  const eolFindings: CatalogEolFinding[] = [];
  for (const { service, product, pins } of services) {
    const rawCycles = feeds.get(product);
    if (rawCycles === undefined) continue;
    const cycles = normalizeProductCycles(service, rawCycles);
    const selected = selectNewerUpstreamCycles(pins, cycles, nowMs);
    if (selected !== undefined) {
      for (const row of selected.newer) {
        findings.push({
          service,
          catalogMax: selected.catalogMax,
          cycle: row.cycle,
          releaseDate: row.releaseDate,
        });
      }
    }
    eolFindings.push(...assessCatalogEol(service, pins, cycles, nowMs));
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
  eolFindings.sort((left, right) => {
    if (left.status !== right.status) return left.status === "eol" ? -1 : 1;
    if (left.allVersionsEol !== right.allVersionsEol) return left.allVersionsEol ? -1 : 1;
    if (left.service !== right.service) return left.service < right.service ? -1 : 1;
    const leftParts = parseVersion(left.version.split(" ")[0] ?? left.version);
    const rightParts = parseVersion(right.version.split(" ")[0] ?? right.version);
    if (leftParts !== undefined && rightParts !== undefined) {
      return compareVersions(leftParts, rightParts);
    }
    return left.version < right.version ? -1 : left.version > right.version ? 1 : 0;
  });
  return failures.length === 0
    ? { findings, eolFindings, checkedProducts: products.length }
    : {
        findings,
        eolFindings,
        checkedProducts: products.length,
        failedProducts,
        fetchError: `Failed to fetch ${failures.join("; ")}`,
      };
};
