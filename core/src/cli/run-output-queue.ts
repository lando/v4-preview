import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { type Cause, Deferred, Effect, Fiber, Queue } from "effect";
import type { makePromptDelivery } from "./prompt-delivery";

const maxBytes = 1024 * 1024;
const maxEntries = 1024;

type OverflowLimit = "bytes" | "entries";

type QueueEntry =
  | { readonly kind: "write"; readonly deliver: Effect.Effect<void> }
  | { readonly kind: "truncated"; readonly limit: OverflowLimit };

interface Reservation {
  readonly cancel: Effect.Effect<boolean>;
  readonly measure: () => number;
  /** Expiry entries are Lando's own bookkeeping, not producer output. */
  readonly exemptFromLeaseCap: boolean;
  bytes: number | undefined;
}

export const runOutputSize = (value: unknown): number => {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof Uint8Array) return value.byteLength;
  if (value === undefined) return 0;
  if (value === null || typeof value !== "object") return 8;
  let bytes = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    bytes += 8 + Buffer.byteLength(key) + runOutputSize(Reflect.get(value, key));
    if (bytes > maxBytes) break;
  }
  return bytes;
};

export const makeRunOutputQueue = Effect.fnUntraced(function* (
  gate: ReturnType<typeof makePromptDelivery>,
  output: { readonly end: Effect.Effect<void>; readonly truncated: Effect.Effect<void> },
) {
  const queue = yield* Queue.unbounded<QueueEntry, Cause.Done>();
  const pending = new Set<Reservation>();
  let bytes = 0;
  let hasUnmeasured = false;
  let truncated = false;
  const warn = (limit: OverflowLimit) =>
    publishCommandWarnings([
      {
        code: "LANDO_RUN_OUTPUT_TRUNCATED",
        message:
          limit === "bytes"
            ? "Run output passed 1 MiB while a prompt waited for an answer; Lando dropped the rest of this run's output."
            : "Run output passed the 1,024-write buffer limit while a prompt waited for an answer; Lando dropped the rest of this run's output.",
        remediation:
          "Answer the prompt sooner, or supply answers with flags or `--yes` so the command does not wait.",
      },
    ]);
  const worker = yield* Effect.forkScoped(
    Queue.take(queue).pipe(
      Effect.flatMap((entry) => {
        switch (entry.kind) {
          case "write":
            return gate.deliver(entry.deliver);
          case "truncated":
            return gate.deliver(output.truncated).pipe(Effect.andThen(warn(entry.limit)));
          default:
            return entry satisfies never;
        }
      }),
      Effect.forever,
      Effect.catchTag("Done", () => gate.deliver(output.end)),
      Effect.ensuring(
        Queue.shutdown(queue).pipe(
          Effect.andThen(Effect.forEach(pending, ({ cancel }) => cancel, { discard: true })),
          Effect.andThen(Effect.sync(() => pending.clear())),
        ),
      ),
    ),
  );
  const sizeWhileLeased = (measure: () => number): number | OverflowLimit => {
    let entries = 0;
    for (const reservation of pending) if (!reservation.exemptFromLeaseCap) entries += 1;
    if (entries >= maxEntries) return "entries";
    // Writes already queued when the lease opened were not sized on the normal delivery path.
    if (hasUnmeasured) {
      for (const reservation of pending) {
        if (reservation.bytes === undefined) {
          reservation.bytes = reservation.measure();
          bytes += reservation.bytes;
          if (bytes > maxBytes) return "bytes";
        }
      }
      hasUnmeasured = false;
    }
    const size = measure();
    return bytes + size > maxBytes ? "bytes" : size;
  };
  const submit = Effect.fnUntraced(function* <E>(
    measure: () => number,
    write: () => Effect.Effect<void, E>,
    options?: { readonly exemptFromLeaseCap?: boolean },
  ): Effect.fn.Return<void, E> {
    const receipt = yield* Deferred.make<void, E>();
    const admission = yield* Effect.sync(() => {
      if (truncated) return "completed";
      const leased = gate.isLeased();
      const exempt = options?.exemptFromLeaseCap === true;
      const size = leased && !exempt ? sizeWhileLeased(measure) : undefined;
      if (typeof size === "string") {
        truncated = true;
        Queue.offerUnsafe(queue, { kind: "truncated", limit: size });
        return "completed";
      }
      const reservation: Reservation = {
        measure,
        bytes: size,
        exemptFromLeaseCap: exempt,
        cancel: Deferred.interrupt(receipt),
      };
      const delivery = Effect.exit(write()).pipe(
        Effect.flatMap((exit) => Deferred.done(receipt, exit)),
        Effect.andThen(
          Effect.sync(() => {
            pending.delete(reservation);
            bytes -= reservation.bytes ?? 0;
          }),
        ),
      );
      if (!Queue.offerUnsafe(queue, { kind: "write", deliver: delivery })) return "closed";
      if (exempt) reservation.bytes = 0;
      else if (size === undefined) hasUnmeasured = true;
      else bytes += size;
      pending.add(reservation);
      if (!leased) return "await";
      Deferred.doneUnsafe(receipt, Effect.void);
      return "completed";
    });
    switch (admission) {
      case "completed":
        return;
      case "await":
        return yield* Deferred.await(receipt);
      case "closed":
        return yield* Effect.interrupt;
      default:
        return admission satisfies never;
    }
  });
  return { submit, end: Queue.end(queue).pipe(Effect.andThen(Fiber.join(worker))) };
});
