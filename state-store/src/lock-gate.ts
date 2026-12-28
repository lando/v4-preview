import type { StateLockOptions } from "@lando/sdk/services";
import { Deferred, Effect, Option, type Scope } from "effect";

type Mode = NonNullable<StateLockOptions["mode"]>;
export type LockGateEvent = "granted" | "setup-started" | "setup-done";
type Waiter = Deferred.Deferred<LockGateEvent>;

export interface LockGateTicket {
  readonly mode: Mode;
  granted: boolean;
  waiter: Waiter | undefined;
}

type Gate = {
  readonly queue: Set<LockGateTicket>;
  readonly setupStartWaiters: Set<Waiter>;
  readonly setupDoneWaiters: Set<Waiter>;
  holders: number;
  setupActive: number;
  mode: Mode;
};

const grantReady = (gate: Gate) => {
  // Only admit a contiguous batch of readers, never readers behind a writer.
  for (const ticket of gate.queue) {
    if (gate.holders > 0 && (gate.mode === "exclusive" || ticket.mode === "exclusive")) break;
    gate.queue.delete(ticket);
    gate.mode = ticket.mode;
    gate.holders++;
    ticket.granted = true;
    if (ticket.waiter !== undefined) {
      const waiter = ticket.waiter;
      ticket.waiter = undefined;
      Deferred.doneUnsafe(waiter, Effect.succeed("granted"));
    }
  }
};

const notifyWaiters = (waiters: Set<Waiter>, event: LockGateEvent) => {
  for (const waiter of waiters) {
    Deferred.doneUnsafe(waiter, Effect.succeed(event));
  }
  waiters.clear();
};

const cleanupGateIfIdle = (gates: Map<string, Gate>, path: string, gate: Gate) => {
  if (
    gate.holders === 0 &&
    gate.queue.size === 0 &&
    gate.setupActive === 0 &&
    gate.setupStartWaiters.size === 0 &&
    gate.setupDoneWaiters.size === 0
  ) {
    gates.delete(path);
  }
};

export interface ObservedLockGate {
  readonly enqueue: (path: string, mode: Mode) => Effect.Effect<LockGateTicket, never, Scope.Scope>;
  readonly isSetupActive: (path: string) => boolean;
  readonly awaitNext: (
    path: string,
    ticket: LockGateTicket,
    watch: "grant-only" | "setup-start" | "setup-done",
    timeoutMs?: number,
  ) => Effect.Effect<Option.Option<LockGateEvent>>;
  readonly trackSetup: <A, E, R>(path: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * A FIFO, writer-preferring in-process gate per path with setup-phase visibility.
 * Registering the ticket and its cleanup happens atomically; waiting for
 * readiness happens outside the mask without forking extra fibers. Time a holder
 * spends in one-time setup (such as Windows ACL enforcement) is observable so
 * waiters do not count it against their contention budget.
 */
export const makeObservedLockGate = (): ObservedLockGate => {
  const gates = new Map<string, Gate>();
  const getOrCreate = (path: string, mode: Mode): Gate => {
    let gate = gates.get(path);
    if (gate === undefined) {
      gate = {
        queue: new Set<LockGateTicket>(),
        setupStartWaiters: new Set<Waiter>(),
        setupDoneWaiters: new Set<Waiter>(),
        holders: 0,
        setupActive: 0,
        mode,
      };
      gates.set(path, gate);
    }
    return gate;
  };

  const enqueue: ObservedLockGate["enqueue"] = (path, mode) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const gate = getOrCreate(path, mode);
        const ticket: LockGateTicket = { mode, granted: false, waiter: undefined };
        gate.queue.add(ticket);
        grantReady(gate);
        return { gate, ticket };
      }),
      ({ gate, ticket }) =>
        Effect.sync(() => {
          ticket.waiter = undefined;
          // A ticket absent from the queue has already been granted, even if its fiber has not resumed.
          if (!gate.queue.delete(ticket)) gate.holders--;
          grantReady(gate);
          cleanupGateIfIdle(gates, path, gate);
        }),
    ).pipe(Effect.map(({ ticket }) => ticket));

  const isSetupActive = (path: string): boolean => (gates.get(path)?.setupActive ?? 0) > 0;

  const awaitNext: ObservedLockGate["awaitNext"] = (path, ticket, watch, timeoutMs) =>
    Effect.scoped(
      Effect.acquireRelease(
        Effect.sync(() => {
          if (ticket.granted) return { immediate: "granted" as const };
          const gate = gates.get(path);
          if (watch === "setup-start" && (gate?.setupActive ?? 0) > 0) {
            return { immediate: "setup-started" as const };
          }
          if (watch === "setup-done" && (gate?.setupActive ?? 0) === 0) {
            return { immediate: "setup-done" as const };
          }
          const waiter = Deferred.makeUnsafe<LockGateEvent>();
          ticket.waiter = waiter;
          if (gate !== undefined) {
            if (watch === "setup-start") gate.setupStartWaiters.add(waiter);
            else if (watch === "setup-done") gate.setupDoneWaiters.add(waiter);
          }
          return { gate, waiter };
        }),
        (state) =>
          Effect.sync(() => {
            if ("immediate" in state) return;
            if (ticket.waiter === state.waiter) ticket.waiter = undefined;
            if (state.gate !== undefined) {
              state.gate.setupStartWaiters.delete(state.waiter);
              state.gate.setupDoneWaiters.delete(state.waiter);
              cleanupGateIfIdle(gates, path, state.gate);
            }
          }),
      ).pipe(
        Effect.flatMap((state) => {
          if ("immediate" in state) return Effect.succeed(Option.some(state.immediate));
          const awaited = Deferred.await(state.waiter);
          return timeoutMs === undefined
            ? Effect.map(awaited, Option.some)
            : awaited.pipe(Effect.timeoutOption(timeoutMs));
        }),
      ),
    );

  const trackSetup: ObservedLockGate["trackSetup"] = (path, effect) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const gate = getOrCreate(path, "exclusive");
        const wasIdle = gate.setupActive === 0;
        gate.setupActive += 1;
        if (wasIdle) notifyWaiters(gate.setupStartWaiters, "setup-started");
        return gate;
      }),
      () => effect,
      (gate) =>
        Effect.sync(() => {
          gate.setupActive = Math.max(0, gate.setupActive - 1);
          if (gate.setupActive === 0) notifyWaiters(gate.setupDoneWaiters, "setup-done");
          cleanupGateIfIdle(gates, path, gate);
        }),
    );

  return { enqueue, isSetupActive, awaitNext, trackSetup };
};

export const lockGate = makeObservedLockGate();
