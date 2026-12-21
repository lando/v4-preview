/**
 * Pure decisions for the heavy-command limiter: whether it engages, the memory budget every
 * heavy command on this host shares, and what one command reserves from it and is capped at.
 */

export const HEAVY_ENV = {
  memoryMax: "LANDO_HEAVY_MEMORY_MAX",
  swapMax: "LANDO_HEAVY_SWAP_MAX",
  /** Set in the workload's environment to its scope; a nested heavy command passes through. */
  held: "LANDO_HEAVY_SCOPE",
} as const;

type Env = Readonly<Record<string, string | undefined>>;

const GIB = 1024 ** 3;

/**
 * Memory kept out of the shared budget: agent and editor servers, Podman, page cache, and the
 * focused tests and filtered typechecks that never reserve.
 */
const reserveBytes = (memTotal: number): number => Math.min(memTotal / 2, Math.max(4 * GIB, memTotal / 4));

/** What all heavy commands on this host reserve from together. Every caller derives the same value. */
export const sharedBytes = (memTotal: number): number => Math.floor(memTotal - reserveBytes(memTotal));

/**
 * memory.peak per label, rounded up, measured on a 24-CPU, 31 GiB Linux host: `tsc -b` cold
 * 15.3 GB; `gate:pr` steps 14.4 GB (its typecheck); unit shard 1/4 4.7 GB; knip 0.6 GB. A label
 * not listed has not been measured and reserves the whole shared budget.
 */
const MEASURED: ReadonlyMap<string, number> = new Map([
  ["typecheck", 15 * GIB],
  ["gate-pr", 15 * GIB],
  ["test-unit-shard", 6 * GIB],
  ["unused-exports", GIB],
]);

export const MEASURED_LABELS: readonly string[] = [...MEASURED.keys()];

/** Headroom of a command's cap over its reservation, for a run that peaks above the measured one. */
const CAP_FACTOR = 1.4;

/** Small enough that a runaway dies at its cap instead of thrashing swap for minutes. */
const DEFAULT_SWAP_MAX_BYTES = GIB;
const MIN_MEMORY_MAX = 64 * 1024 ** 2;

type Tool = "flock" | "systemd-run" | "systemctl";

export type Engagement =
  | {
      readonly kind: "limited";
      readonly flock: string;
      readonly systemdRun: string;
      readonly systemctl: string;
    }
  /** No pool or scope is possible: it runs, with a note, holding nothing. */
  | { readonly kind: "uncapped"; readonly missing: Tool }
  | { readonly kind: "pass-through"; readonly reason: "ci" | "platform" | "nested" };

const isCi = (env: Env): boolean => {
  const value = env.CI;
  return value !== undefined && value !== "" && value !== "false" && value !== "0";
};

export const engagement = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  readonly which: (name: Tool) => string | null;
}): Engagement => {
  if (isCi(input.env)) return { kind: "pass-through", reason: "ci" };
  if (input.platform !== "linux") return { kind: "pass-through", reason: "platform" };
  if (input.env[HEAVY_ENV.held] !== undefined) return { kind: "pass-through", reason: "nested" };
  const flock = input.which("flock");
  if (flock === null) return { kind: "uncapped", missing: "flock" };
  const systemdRun = input.which("systemd-run");
  if (systemdRun === null) return { kind: "uncapped", missing: "systemd-run" };
  const systemctl = input.which("systemctl");
  if (systemctl === null) return { kind: "uncapped", missing: "systemctl" };
  return { kind: "limited", flock, systemdRun, systemctl };
};

export interface Reservation {
  /** Held against the shared budget for as long as the command's scope is loaded. */
  readonly reserve: number;
  readonly memoryMax: number;
  readonly swapMax: number;
}

export class HeavyConfigError extends Error {
  override readonly name = "HeavyConfigError";
}

const UNITS: Readonly<Record<string, number>> = { "": 1, K: 1024, M: 1024 ** 2, G: GIB, T: 1024 ** 4 };

/** systemd-style sizes: bytes, or a number with a K, M, G, or T suffix (base 1024). */
const parseByteSize = (text: string): number | undefined => {
  const match = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(text.trim());
  const unit = UNITS[match?.[2]?.toUpperCase() ?? ""];
  if (match === null || unit === undefined) return undefined;
  return Math.floor(Number(match[1]) * unit);
};

export const formatBytes = (bytes: number): string =>
  bytes < GIB ? `${Math.round(bytes / 1024 ** 2)}M` : `${(bytes / GIB).toFixed(1)}G`;

const sizeOverride = (env: Env, name: string, minimum: number): number | undefined => {
  const text = env[name];
  if (text === undefined) return undefined;
  const bytes = parseByteSize(text);
  if (bytes === undefined || bytes < minimum)
    throw new HeavyConfigError(`${name}=${text} is not a size such as 18G or 4096M`);
  return bytes;
};

/**
 * What a command with `label` reserves and is capped at. The reservation is its measured peak,
 * or the whole shared budget when unmeasured; the cap leaves headroom above it. A
 * LANDO_HEAVY_MEMORY_MAX override sets the cap and raises the reservation to match, never above
 * the shared budget, so it cannot make room that admission did not grant.
 */
export const reservation = (label: string, memTotal: number, env: Env): Reservation => {
  const shared = sharedBytes(memTotal);
  const measured = Math.min(shared, MEASURED.get(label) ?? shared);
  const override = sizeOverride(env, HEAVY_ENV.memoryMax, MIN_MEMORY_MAX);
  return {
    reserve: override === undefined ? measured : Math.min(shared, Math.max(measured, override)),
    memoryMax: override ?? Math.min(shared, Math.ceil(measured * CAP_FACTOR)),
    swapMax: sizeOverride(env, HEAVY_ENV.swapMax, 0) ?? DEFAULT_SWAP_MAX_BYTES,
  };
};
