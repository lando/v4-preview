/**
 * Admission to the heavy-command pool. Holding the pool mutex, a waiter reads the ledger,
 * releases settled scopes it can prove empty, asks systemd to stop scopes whose wrapper is
 * gone, and starts its own scope only when every loaded reservation plus its own fits in the
 * shared budget. Nothing is released on a guess: an unprovable unit keeps its reservation.
 */
import {
  type LedgerUnit,
  RUNNING_STATES,
  type Reserved,
  unitReservation,
  waitingLine,
} from "./heavy-command-ledger.ts";
import type { Pool } from "./heavy-command-lock.ts";
import {
  type Clock,
  QUERY_TIMEOUT_MS,
  type Systemd,
  readLedger,
  releaseSettled,
} from "./heavy-command-scope.ts";

interface AdmissionInput<T> {
  readonly systemd: Systemd;
  readonly pool: Pool;
  readonly clock: Clock;
  readonly stderr: (line: string) => void;
  /** Start time of a live process; undefined when no process has that pid or it is a zombie. */
  readonly processStart: (pid: number) => string | undefined;
  readonly label: string;
  readonly wanted: number;
  readonly shared: number;
  /**
   * Runs holding the mutex once the reservation fits, given the units it was admitted beside:
   * starts the scope and proves it running, or kills its launcher, before the mutex is released.
   */
  readonly start: (units: readonly LedgerUnit[]) => Promise<T>;
}

const POLL_MS = 1_000;
const REPEAT_MS = 60_000;

type Round<T> =
  | { readonly kind: "started"; readonly value: T }
  | { readonly kind: "waiting"; readonly key: string; readonly line: string };

/**
 * Waits until the reservation fits, then returns what `start` returned. While waiting it prints
 * who holds the budget whenever that changes and at least once a minute.
 */
export const admit = async <T>(input: AdmissionInput<T>): Promise<T> => {
  const stopRequested = new Set<string>();
  const noted = new Set<string>();
  /** Only a unit whose name records its owner can be proven orphaned. */
  const ownerGone = (unit: LedgerUnit): boolean =>
    unit.owner !== undefined && input.processStart(unit.owner.pid) !== unit.owner.start;

  const stopOrphan = async (unit: LedgerUnit): Promise<void> => {
    const stop = [input.systemd.systemctl, "--user", "stop", "--no-block", unit.id];
    if ((await input.systemd.run(stop, QUERY_TIMEOUT_MS)).code !== 0) return;
    stopRequested.add(unit.id);
    input.stderr(
      `[heavy] ${input.label}: stopping scope ${unit.id}${unit.holder === undefined ? "" : ` of ${unit.holder.label}`}, ` +
        `whose wrapper (pid ${unit.owner?.pid}) is gone; its reservation lasts until the scope is gone`,
    );
  };

  const account = async (unit: LedgerUnit): Promise<number> => {
    const reserve = unitReservation(unit, input.shared);
    try {
      if (RUNNING_STATES.has(unit.active)) {
        if (unit.active === "active" && !stopRequested.has(unit.id) && ownerGone(unit))
          await stopOrphan(unit);
        return reserve;
      }
      // A live wrapper is still ending its own scope and reading its Result; leave the scope to it.
      if (unit.owner !== undefined && !ownerGone(unit)) return reserve;
      return (await releaseSettled(input.systemd, unit)) === undefined ? 0 : reserve;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (!noted.has(unit.id))
        input.stderr(`[heavy] ${input.label}: could not check scope ${unit.id}: ${error.message}`);
      noted.add(unit.id);
      return reserve;
    }
  };

  const round = async (): Promise<Round<T>> => {
    const ledger = await readLedger(input.systemd);
    if (ledger.kind === "unknown")
      return {
        kind: "waiting",
        key: ledger.detail,
        line: `[heavy] ${input.label} is waiting: cannot read the lando-heavy scopes (${ledger.detail})`,
      };
    input.pool.sweep(new Set(ledger.units.map((unit) => unit.id.replace(/\.scope$/, ""))));
    const reserved: Reserved[] = [];
    for (const unit of ledger.units) {
      const reserve = await account(unit);
      if (reserve > 0) reserved.push({ unit, reserve });
    }
    const used = reserved.reduce((sum, entry) => sum + entry.reserve, 0);
    if (used + input.wanted <= input.shared)
      return { kind: "started", value: await input.start(ledger.units) };
    return {
      kind: "waiting",
      key: reserved.map(({ unit, reserve }) => `${unit.id}:${unit.active}:${reserve}`).join(","),
      line: waitingLine({
        label: input.label,
        wanted: input.wanted,
        shared: input.shared,
        reserved,
        now: input.clock.now(),
      }),
    };
  };

  let reported: { readonly key: string; readonly at: number } | undefined;
  while (true) {
    const attempt = await input.pool.exclusive(round);
    const outcome: Round<T> =
      attempt.kind === "held"
        ? attempt.value
        : {
            kind: "waiting",
            key: "lock",
            line: `[heavy] ${input.label} is waiting for the heavy-command pool lock`,
          };
    if (outcome.kind === "started") return outcome.value;
    const now = input.clock.now();
    if (reported?.key !== outcome.key || now - reported.at >= REPEAT_MS) {
      input.stderr(outcome.line);
      reported = { key: outcome.key, at: now };
    }
    // A busy mutex already waited.
    if (attempt.kind === "held") await input.clock.sleep(POLL_MS);
  }
};
