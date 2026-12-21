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
const SINGLE_BUILDER = ["--builders", "1"] as const;

/**
 * Memory kept out of the shared budget: agent and editor servers, Podman, page cache, and the
 * focused tests and filtered typechecks that never reserve.
 */
const reserveBytes = (memTotal: number): number => Math.min(memTotal / 2, Math.max(4 * GIB, memTotal / 4));

/** What all heavy commands on this host reserve from together. Every caller derives the same value. */
export const sharedBytes = (memTotal: number): number => Math.floor(memTotal - reserveBytes(memTotal));

interface Measured {
  readonly label: string;
  readonly bytes: number;
  /** The command shape that was measured, when the label alone does not fix it. */
  readonly shape?: { readonly text: string; readonly matches: (command: readonly string[]) => boolean };
}

const isTscBuild = ([name, flag]: readonly string[]): boolean =>
  name === "tsc" && (flag === "-b" || flag === "--build");

const buildersValue = (command: readonly string[]): string | undefined => {
  const index = command.lastIndexOf(SINGLE_BUILDER[0]);
  return index < 0 ? undefined : command[index + 1];
};

/**
 * Cold `tsc -b` on a 24-CPU, 31 GiB Linux host (single runs, load ~4): default 15.86 GB / 79 s;
 * `--builders 1` 10.05 GB / 63 s; `--checkers 1` 10.12 GB / 74 s; `--singleThreaded`
 * 8.00 GB / 102 s. `gate:pr` peaks at its nested typecheck; unit shard 1/4 peaked at 4.7 GB,
 * knip at 0.6 GB. Unmeasured labels or command shapes reserve the whole budget.
 */
const MEASURED: readonly Measured[] = [
  {
    label: "typecheck",
    bytes: 10 * GIB,
    shape: {
      text: SINGLE_BUILDER.join(" "),
      matches: (command) => isTscBuild(command) && buildersValue(command) === SINGLE_BUILDER[1],
    },
  },
  { label: "gate-pr", bytes: 10 * GIB },
  {
    label: "test-unit-shard",
    bytes: 6 * GIB,
    shape: { text: "<i>/4", matches: (command) => command.some((arg) => /^\d+\/4$/.test(arg)) },
  },
  { label: "unused-exports", bytes: GIB },
];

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

export interface HeavyRequest {
  readonly label: string;
  readonly command: readonly string[];
}

/** One builder cuts the measured cold typecheck peak from 15.86 to 10.05 GB. CI runs unchanged. */
export const localCommand = ({ label, command }: HeavyRequest, mode: Engagement): readonly string[] => {
  if (mode.kind === "pass-through" && mode.reason === "ci") return command;
  return label === "typecheck" && isTscBuild(command) && buildersValue(command) === undefined
    ? [...command, ...SINGLE_BUILDER]
    : command;
};

const caps = (measured: number | undefined, memTotal: number, env: Env): Reservation => {
  const shared = sharedBytes(memTotal);
  const peak = Math.min(shared, measured ?? shared);
  const override = sizeOverride(env, HEAVY_ENV.memoryMax, MIN_MEMORY_MAX);
  return {
    reserve: override === undefined ? peak : Math.min(shared, Math.max(peak, override)),
    memoryMax: override ?? Math.min(shared, Math.ceil(peak * CAP_FACTOR)),
    swapMax: sizeOverride(env, HEAVY_ENV.swapMax, 0) ?? DEFAULT_SWAP_MAX_BYTES,
  };
};

/**
 * What a command reserves and is capped at. The reservation is its measured peak, or the whole
 * shared budget when unmeasured; the cap leaves headroom above it. A LANDO_HEAVY_MEMORY_MAX
 * override sets the cap and raises the reservation to match, never above the shared budget, so
 * it cannot make room that admission did not grant.
 */
export const reservation = (request: HeavyRequest, memTotal: number, env: Env): Reservation =>
  caps(
    MEASURED.find((entry) => entry.label === request.label && (entry.shape?.matches(request.command) ?? true))
      ?.bytes,
    memTotal,
    env,
  );

/** Every measured command and the catch-all, as `--help` lists them for this host. */
export const budgetTable = (
  memTotal: number,
  env: Env,
): readonly (Reservation & { readonly name: string })[] => [
  ...MEASURED.map((entry) => ({
    name: entry.shape === undefined ? entry.label : `${entry.label} ${entry.shape.text}`,
    ...caps(entry.bytes, memTotal, env),
  })),
  { name: "anything else", ...caps(undefined, memTotal, env) },
];
