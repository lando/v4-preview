/**
 * The heavy-command ledger is systemd itself. Every heavy command runs in a transient
 * `lando-heavy-*.scope`, and its memory reservation exists exactly while that unit is loaded,
 * so no record can drift from what systemd runs. A unit's name carries the identity of the
 * wrapper that owns it, so orphan recovery never depends on anything else; its Description
 * carries the reservation and what to show while others wait.
 */
import { formatBytes } from "./heavy-command-plan.ts";

export const UNIT_PATTERN = "lando-heavy-*.scope";

export const SHOW_PROPERTIES = [
  "Id",
  "LoadState",
  "ActiveState",
  "Result",
  "Description",
  "MemoryMax",
  "MemorySwapMax",
  "ControlGroup",
  "Slice",
] as const;

/** States in which a unit may still have processes; any other loaded unit has settled. */
export const RUNNING_STATES: ReadonlySet<string> = new Set([
  "active",
  "activating",
  "deactivating",
  "reloading",
  "refreshing",
]);

/** The wrapper that supervises a scope: its pid and start time (field 22 of /proc/<pid>/stat). */
export interface Owner {
  readonly pid: number;
  /** Tells a reused pid apart from the wrapper. */
  readonly start: string;
}

/** `lando-heavy-<label>-<pid>-<start>-<nonce>`: the owner is parsed from the end, so any label works. */
export const scopeUnit = (label: string, owner: Owner, nonce: string): string =>
  `lando-heavy-${label.replace(/[^A-Za-z0-9_-]/g, "-")}-${owner.pid}-${owner.start}-${nonce}`;

const OWNED = /-(\d+)-(\d+)-[A-Za-z0-9]+\.scope$/;

const ownerOf = (id: string): Owner | undefined => {
  const match = OWNED.exec(id);
  const pid = Number(match?.[1]);
  return match?.[2] !== undefined && Number.isSafeInteger(pid) && pid > 0
    ? { pid, start: match[2] }
    : undefined;
};

export interface Holder {
  readonly reserve: number;
  readonly worktree: string;
  readonly label: string;
  readonly command: string;
  readonly startedAt: number;
}

const DESCRIPTION_PREFIX = "lando-heavy ";
const COMMAND_LIMIT = 200;

const shorten = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

export const holderDescription = (holder: Holder): string =>
  `${DESCRIPTION_PREFIX}${JSON.stringify({ ...holder, command: shorten(holder.command, COMMAND_LIMIT) })}`;

const positiveInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const parseHolder = (description: string): Holder | undefined => {
  if (!description.startsWith(DESCRIPTION_PREFIX)) return undefined;
  const value = parseJson(description.slice(DESCRIPTION_PREFIX.length));
  return typeof value === "object" &&
    value !== null &&
    "reserve" in value &&
    positiveInteger(value.reserve) &&
    "worktree" in value &&
    typeof value.worktree === "string" &&
    "label" in value &&
    typeof value.label === "string" &&
    "command" in value &&
    typeof value.command === "string" &&
    "startedAt" in value &&
    typeof value.startedAt === "number"
    ? {
        reserve: value.reserve,
        worktree: value.worktree,
        label: value.label,
        command: value.command,
        startedAt: value.startedAt,
      }
    : undefined;
};

export interface LedgerUnit {
  readonly id: string;
  readonly loaded: boolean;
  readonly active: string;
  readonly result: string;
  /** Undefined when the name is not one this limiter gave. */
  readonly owner: Owner | undefined;
  /** Undefined when the Description is not one this limiter wrote. */
  readonly holder: Holder | undefined;
  /** Undefined when MemoryMax is unset (infinity) or unreadable. */
  readonly memoryMax: number | undefined;
  /** Undefined when MemorySwapMax is unset (infinity) or unreadable. */
  readonly swapMax: number | undefined;
  /** Empty once systemd has released the cgroup, which may still hold processes. */
  readonly controlGroup: string;
  readonly slice: string;
}

/** Parses `systemctl show` output: one block of Key=Value lines per unit, blank-line separated. */
export const parseUnits = (stdout: string): readonly LedgerUnit[] =>
  stdout.split(/\n\s*\n/).flatMap((block) => {
    const values = new Map(
      block.split("\n").flatMap((line) => {
        const separator = line.indexOf("=");
        return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
      }),
    );
    const id = values.get("Id");
    if (id === undefined || id === "") return [];
    const memoryMax = Number(values.get("MemoryMax"));
    const swapText = values.get("MemorySwapMax") ?? "";
    return [
      {
        id,
        loaded: values.get("LoadState") === "loaded",
        active: values.get("ActiveState") ?? "",
        result: values.get("Result") ?? "",
        owner: ownerOf(id),
        holder: parseHolder(values.get("Description") ?? ""),
        memoryMax: positiveInteger(memoryMax) ? memoryMax : undefined,
        swapMax: /^\d+$/.test(swapText) ? Number(swapText) : undefined,
        controlGroup: values.get("ControlGroup") ?? "",
        slice: values.get("Slice") ?? "",
      },
    ];
  });

/** A unit's reservation: what its holder recorded, else its cap, else the whole budget (fail closed). */
export const unitReservation = (unit: LedgerUnit, shared: number): number =>
  unit.holder?.reserve ?? unit.memoryMax ?? shared;

export interface Reserved {
  readonly unit: LedgerUnit;
  readonly reserve: number;
}

const elapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
};

const reservedBy = ({ unit, reserve }: Reserved, now: number): string => {
  const state = unit.active === "active" ? "" : `, ${unit.active}`;
  const pid = unit.owner === undefined ? "" : `pid ${unit.owner.pid} `;
  const who =
    unit.holder === undefined
      ? `${unit.id} (holder unknown${state})`
      : `${unit.holder.label} (${pid}in ${unit.holder.worktree}: ` +
        `${shorten(unit.holder.command, 100)}, ${elapsed(now - unit.holder.startedAt)}${state})`;
  return `${formatBytes(reserve)} reserved by ${who}`;
};

export const waitingLine = (input: {
  readonly label: string;
  readonly wanted: number;
  readonly shared: number;
  readonly reserved: readonly Reserved[];
  readonly now: number;
}): string =>
  `[heavy] ${input.label} is waiting for ${formatBytes(input.wanted)} of ${formatBytes(input.shared)}: ` +
  input.reserved.map((entry) => reservedBy(entry, input.now)).join("; ");
