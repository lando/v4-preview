import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { type Cause, Deferred, Effect, Fiber, Queue } from "effect";
import type { makePromptDelivery } from "./prompt-delivery";

const maxBytes = 1024 * 1024;
const maxEntries = 1024;

type QueueEntry =
  | { readonly kind: "write"; readonly deliver: Effect.Effect<void> }
  | { readonly kind: "truncated" };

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
  const pending = new Set<Effect.Effect<boolean>>();
  let bytes = 0;
  let entries = 0;
  let truncated = false;
  const warn = publishCommandWarnings([
    {
      code: "LANDO_RUN_OUTPUT_TRUNCATED",
      message: "Run output was truncated while a prompt was open.",
      remediation: "Provide answers non-interactively to avoid buffering run output during prompts.",
    },
  ]);
  const worker = yield* Effect.forkScoped(
    Queue.take(queue).pipe(
      Effect.flatMap((entry) => {
        switch (entry.kind) {
          case "write":
            return gate.deliver(entry.deliver);
          case "truncated":
            return gate.deliver(output.truncated).pipe(Effect.andThen(warn));
          default:
            return entry satisfies never;
        }
      }),
      Effect.forever,
      Effect.catchTag("Done", () => gate.deliver(output.end)),
      Effect.ensuring(
        Queue.shutdown(queue).pipe(
          Effect.andThen(Effect.forEach(pending, (cancel) => cancel, { discard: true })),
          Effect.andThen(Effect.sync(() => pending.clear())),
        ),
      ),
    ),
  );
  const submit = Effect.fnUntraced(function* <E>(
    size: number,
    write: () => Effect.Effect<void, E>,
  ): Effect.fn.Return<void, E> {
    const receipt = yield* Deferred.make<void, E>();
    const cancel = Deferred.interrupt(receipt);
    const admission = yield* Effect.sync(() => {
      if (truncated) return "completed";
      const leased = gate.isLeased();
      if (leased && (bytes + size > maxBytes || entries >= maxEntries)) {
        truncated = true;
        Queue.offerUnsafe(queue, { kind: "truncated" });
        return "completed";
      }
      const deliver = write();
      const delivery = Effect.sync(() => {
        bytes -= size;
        entries--;
      }).pipe(
        Effect.andThen(Effect.exit(deliver)),
        Effect.flatMap((exit) => Deferred.done(receipt, exit)),
        Effect.andThen(Effect.sync(() => void pending.delete(cancel))),
      );
      if (!Queue.offerUnsafe(queue, { kind: "write", deliver: delivery })) return "closed";
      bytes += size;
      entries++;
      pending.add(cancel);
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
