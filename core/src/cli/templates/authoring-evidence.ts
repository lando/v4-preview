import { Effect } from "effect";
import { type AuthoringEvidence, type AuthoringPhase, CliInvocation } from "../../runtime/invocation-context";

const emit = (observer: ((record: AuthoringEvidence) => void) | undefined, record: AuthoringEvidence) => {
  // Diagnostics must not turn a successful write into a failure (e.g. a closed report pipe).
  try {
    observer?.(record);
  } catch {
    // Best-effort reporting only.
  }
};

export const authoringEvidence = (record: AuthoringEvidence) =>
  Effect.map(CliInvocation, ({ observeAuthoring }) => emit(observeAuthoring, record));

/** The guide host alone installs the observer. A start survives an interrupted phase. */
export const measureAuthoring = <A, E, R>(phase: AuthoringPhase, operation: Effect.Effect<A, E, R>) =>
  Effect.flatMap(CliInvocation, ({ observeAuthoring }) => {
    if (observeAuthoring === undefined) return operation;
    return Effect.gen(function* () {
      const started = performance.now();
      emit(observeAuthoring, { phase, kind: "start" });
      const result = yield* operation;
      emit(observeAuthoring, {
        phase,
        kind: "elapsed",
        elapsedMs: Math.max(0, Math.round(performance.now() - started)),
      });
      return result;
    });
  });
