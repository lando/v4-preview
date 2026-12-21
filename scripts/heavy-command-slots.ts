/**
 * Admission to the host-wide heavy-command pool: the pool's recorded budget, slot polling,
 * and the line a waiter prints. The flock-backed pool lives in heavy-command-pool.ts.
 */
import type { Budget } from "./heavy-command-plan.ts";

/** Advisory record of a slot's holder; the slot's lock, not this record, is the truth. */
export interface Holder {
  /** The supervising wrapper, which holds the slot's lock. */
  readonly pid: number;
  /** The workload's transient scope, or null when it runs uncapped. */
  readonly unit: string | null;
  readonly workloadPid: number;
  readonly worktree: string;
  readonly label: string;
  readonly command: string;
  readonly startedAt: number;
}

export interface HeldSlot {
  readonly slot: number;
  /** The record this slot had when it was taken: an earlier holder that may have left its scope running. */
  readonly previous: Holder | undefined;
  readonly publish: (holder: Holder) => void;
  readonly release: () => void;
}

export type SlotAttempt =
  | { readonly kind: "acquired"; readonly held: HeldSlot }
  | { readonly kind: "busy"; readonly slot: number; readonly holder: Holder | undefined };

export type BusySlot = Extract<SlotAttempt, { readonly kind: "busy" }>;

export interface Pool {
  /** Runs one admission round under the pool mutex, so the budget and the slots it covers agree. */
  readonly exclusive: <T>(round: () => Promise<T>) => Promise<T>;
  readonly recorded: () => Budget | undefined;
  readonly record: (budget: Budget) => void;
  /** Whether any slot of the pool is held right now. */
  readonly active: () => Promise<boolean>;
  /** Never blocks: takes the slot, or reports who holds it. */
  readonly tryAcquire: (slot: number) => Promise<SlotAttempt>;
}

export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** `joined` says the budget is a running pool's, not this caller's. */
type Round =
  | { readonly kind: "admitted"; readonly held: HeldSlot; readonly budget: Budget; readonly joined: boolean }
  | {
      readonly kind: "waiting";
      readonly busy: readonly BusySlot[];
      readonly budget: Budget;
      readonly joined: boolean;
    };

/** The first holder of an idle pool records its budget; everyone admitted while it is held uses it. */
const admissionRound = (pool: Pool, fresh: Budget): Promise<Round> =>
  pool.exclusive(async () => {
    const recorded = pool.recorded();
    const running = recorded !== undefined && (await pool.active()) ? recorded : undefined;
    if (running === undefined) pool.record(fresh);
    const budget = running ?? fresh;
    const joined = running !== undefined;
    const busy: BusySlot[] = [];
    for (let slot = 0; slot < budget.slots; slot++) {
      const attempt = await pool.tryAcquire(slot);
      if (attempt.kind === "acquired") return { kind: "admitted", held: attempt.held, budget, joined };
      busy.push(attempt);
    }
    return { kind: "waiting", busy, budget, joined };
  });

const POLL_MS = 1_000;
const REPEAT_MS = 60_000;
/** A new holder publishes its record milliseconds after it takes the slot. */
const PUBLISH_GRACE_MS = 2_000;

const holdersKey = (busy: readonly BusySlot[]): string =>
  busy.map(({ slot, holder }) => `${slot}:${holder?.pid ?? "?"}:${holder?.startedAt ?? "?"}`).join(",");

/**
 * Polls the pool until a slot is free. `report` hears the holders whenever they change and at
 * least once a minute, so a waiter never looks hung; a holder still publishing its record is not
 * a change until the grace runs out. `joined` hears the running pool's budget once, whenever
 * this caller did not set it, including when a slot was free at once.
 */
export const admit = async (input: {
  readonly pool: Pool;
  readonly fresh: Budget;
  readonly clock: Clock;
  readonly report: (busy: readonly BusySlot[], budget: Budget) => void;
  readonly joined: (budget: Budget) => void;
}): Promise<{ readonly held: HeldSlot; readonly budget: Budget }> => {
  let reported: { readonly key: string; readonly at: number } | undefined;
  let observed = { key: "", since: input.clock.now() };
  let noted = false;
  while (true) {
    const round = await admissionRound(input.pool, input.fresh);
    if (round.joined && !noted) {
      input.joined(round.budget);
      noted = true;
    }
    if (round.kind === "admitted") return { held: round.held, budget: round.budget };
    const key = holdersKey(round.busy);
    const now = input.clock.now();
    if (key !== observed.key) observed = { key, since: now };
    const settled =
      round.busy.every(({ holder }) => holder !== undefined) || now - observed.since >= PUBLISH_GRACE_MS;
    if ((settled && reported?.key !== key) || (reported !== undefined && now - reported.at >= REPEAT_MS)) {
      input.report(round.busy, round.budget);
      reported = { key, at: now };
    }
    await input.clock.sleep(POLL_MS);
  }
};

const elapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
};

const shortCommand = (command: string): string =>
  command.length > 100 ? `${command.slice(0, 99)}…` : command;

export const waitingLine = (input: {
  readonly label: string;
  readonly slots: number;
  readonly busy: readonly BusySlot[];
  readonly now: number;
}): string => {
  const holders = input.busy.map(({ slot, holder }) =>
    holder === undefined
      ? `slot ${slot + 1} held, holder unknown`
      : `slot ${slot + 1} held by pid ${holder.pid} in ${holder.worktree}: ${holder.label} (${shortCommand(holder.command)}) for ${elapsed(input.now - holder.startedAt)}`,
  );
  const slots = `${input.slots} heavy-command slot${input.slots === 1 ? "" : "s"}`;
  return `[heavy] ${input.label} is waiting: all ${slots} busy; ${holders.join("; ")}`;
};
