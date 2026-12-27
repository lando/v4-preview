import { type TestContext, test } from "bun:test";
import { Context, Effect, Fiber, Option, Supervisor, Tracer } from "effect";

const spanPath = (fiber: Fiber.Fiber<unknown, unknown>): string => {
  const names: string[] = [];
  let span = Context.getOption(fiber.context, Tracer.ParentSpan);
  while (Option.isSome(span) && span.value._tag === "Span") {
    names.push(span.value.name);
    span = span.value.parent;
  }
  return names.reverse().join(" > ");
};

const runContractWithTimeoutDiagnostics = async <A, E>(
  { signal, onTestFinished }: Pick<TestContext, "signal" | "onTestFinished">,
  effect: Effect.Effect<A, E>,
): Promise<A> => {
  const pending = new Map<number, { fiber: Fiber.Fiber<unknown, unknown>; waiting: string }>();
  const supervisor: Supervisor.Supervisor = {
    onStart: (fiber) => {
      pending.set(fiber.id, { fiber, waiting: "runnable" });
    },
    onEnd: (fiber) => {
      pending.delete(fiber.id);
    },
    onBlock: (fiber, blockedOn) => {
      const entry = pending.get(fiber.id);
      if (entry !== undefined)
        entry.waiting = Fiber.isFiber(blockedOn)
          ? `waiting for fiber ${blockedOn.id}`
          : blockedOn === undefined
            ? "waiting for I/O, timer, or promise"
            : "waiting on Effect";
    },
    onUnblock: (fiber) => {
      const entry = pending.get(fiber.id);
      if (entry !== undefined) entry.waiting = "runnable";
    },
  };
  const report = () => {
    const snapshots = Array.from(
      pending.values(),
      ({ fiber, waiting }) => `  fiber ${fiber.id} ${waiting} (${spanPath(fiber) || "no active span"})`,
    );
    Effect.runSync(
      Effect.logError(["Provider contract timed out. Pending Effect fibers:", ...snapshots].join("\n")),
    );
  };
  // Bun aborts the test signal at its deadline. Register the snapshot before Effect's interruption handler.
  signal.addEventListener("abort", report, { once: true });
  try {
    const result = Effect.runPromiseWith(Context.make(Supervisor.Supervisor, supervisor))(effect, { signal });
    onTestFinished(async () => {
      if (signal.aborted) await result.catch(() => undefined);
    });
    return await result;
  } finally {
    signal.removeEventListener("abort", report);
  }
};

export const contractTest = test.extend<{
  runContract: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}>({
  runContract: async ({ signal, onTestFinished }, use) => {
    await use((effect) => runContractWithTimeoutDiagnostics({ signal, onTestFinished }, effect));
  },
});
