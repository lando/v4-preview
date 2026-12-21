/**
 * Pure decisions for the heavy-command limiter: whether it engages, and how
 * many slots and how much memory each heavy command gets on this host.
 */

export const HEAVY_ENV = {
  slots: "LANDO_HEAVY_SLOTS",
  memoryMax: "LANDO_HEAVY_MEMORY_MAX",
  swapMax: "LANDO_HEAVY_SWAP_MAX",
  /** Set in the workload's environment; a nested heavy command passes through. */
  held: "LANDO_HEAVY_SLOT",
} as const;

type Env = Readonly<Record<string, string | undefined>>;

const GIB = 1024 ** 3;

/**
 * memory.peak of the heaviest wrapped command, `bun run typecheck` (tsc 7 -b, cold),
 * measured on a 24-CPU, 31 GiB Linux host: 15.3 GB including page cache, 15.2 GB anonymous.
 */
export const HEAVIEST_PEAK_BYTES = 15.3e9;

/**
 * Memory left outside every slot: agent and editor servers, Podman, page cache, and the
 * focused tests and filtered typechecks that never take a slot.
 */
export const reserveBytes = (memTotal: number): number =>
  Math.min(memTotal / 2, Math.max(4 * GIB, memTotal / 4));

/** Small enough that a runaway dies at its cap instead of thrashing swap for minutes. */
const DEFAULT_SWAP_MAX_BYTES = GIB;

export type Engagement =
  | { readonly kind: "limited"; readonly flock: string }
  | { readonly kind: "pass-through"; readonly reason: "ci" | "platform" | "nested" | "no-flock" };

const isCi = (env: Env): boolean => {
  const value = env.CI;
  return value !== undefined && value !== "" && value !== "false" && value !== "0";
};

export const engagement = (input: {
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  readonly flock: string | null;
}): Engagement => {
  if (isCi(input.env)) return { kind: "pass-through", reason: "ci" };
  if (input.platform !== "linux") return { kind: "pass-through", reason: "platform" };
  if (input.env[HEAVY_ENV.held] !== undefined) return { kind: "pass-through", reason: "nested" };
  if (input.flock === null) return { kind: "pass-through", reason: "no-flock" };
  return { kind: "limited", flock: input.flock };
};

export interface Budget {
  readonly slots: number;
  readonly memoryMax: number;
  readonly swapMax: number;
}

export class HeavyConfigError extends Error {
  override readonly name = "HeavyConfigError";
}

const UNITS: Readonly<Record<string, number>> = { "": 1, K: 1024, M: 1024 ** 2, G: GIB, T: 1024 ** 4 };

/** systemd-style sizes: bytes, or a number with a K, M, G, or T suffix (base 1024). */
export const parseByteSize = (text: string): number | undefined => {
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

const slotOverride = (env: Env): number | undefined => {
  const text = env[HEAVY_ENV.slots];
  if (text === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(text))
    throw new HeavyConfigError(`${HEAVY_ENV.slots}=${text} is not a positive integer`);
  return Number(text);
};

const MIN_MEMORY_MAX = 64 * 1024 ** 2;

/**
 * The budget the first holder of an idle pool records for everyone. Slots default to how many
 * of the heaviest command fit beside the reserve, and each slot's MemoryMax to an equal share
 * of that memory, so the slots together never exceed it.
 */
export const budget = (memTotal: number, env: Env): Budget => {
  const shared = memTotal - reserveBytes(memTotal);
  const slots = slotOverride(env) ?? Math.max(1, Math.floor(shared / HEAVIEST_PEAK_BYTES));
  return {
    slots,
    memoryMax: sizeOverride(env, HEAVY_ENV.memoryMax, MIN_MEMORY_MAX) ?? Math.floor(shared / slots),
    swapMax: sizeOverride(env, HEAVY_ENV.swapMax, 0) ?? DEFAULT_SWAP_MAX_BYTES,
  };
};

/** The override variables whose explicit values the running pool does not use. */
export const ignoredOverrides = (env: Env, pool: Budget): readonly string[] => [
  ...((slotOverride(env) ?? pool.slots) === pool.slots ? [] : [HEAVY_ENV.slots]),
  ...((sizeOverride(env, HEAVY_ENV.memoryMax, MIN_MEMORY_MAX) ?? pool.memoryMax) === pool.memoryMax
    ? []
    : [HEAVY_ENV.memoryMax]),
  ...((sizeOverride(env, HEAVY_ENV.swapMax, 0) ?? pool.swapMax) === pool.swapMax ? [] : [HEAVY_ENV.swapMax]),
];

const positiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** Parses a recorded pool budget; anything else is treated as no record. */
export const parseBudget = (value: unknown): Budget | undefined =>
  typeof value === "object" &&
  value !== null &&
  "slots" in value &&
  positiveInteger(value.slots) &&
  "memoryMax" in value &&
  positiveInteger(value.memoryMax) &&
  "swapMax" in value &&
  Number.isSafeInteger(value.swapMax) &&
  Number(value.swapMax) >= 0
    ? { slots: value.slots, memoryMax: value.memoryMax, swapMax: Number(value.swapMax) }
    : undefined;
