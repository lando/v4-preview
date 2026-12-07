import type { RendererNarrationIO } from "@lando/sdk/renderer";
import type { LandoEvent } from "@lando/sdk/services";
import { Clock, Effect, Latch, type Scope } from "effect";

import { renderLandoLine } from "./format.ts";
import { LineNarration } from "./line-narration.ts";
import { decorated } from "./renderer-capabilities.ts";
import { outputJournalFor } from "./renderer-output-journal.ts";
import type { QuietTreeLedger } from "./task-tree-quiet.ts";

interface LineNarrationOptions {
  readonly color: boolean;
  readonly ledger: QuietTreeLedger;
  /** Writes one finished line, newline included. */
  readonly write: (line: string) => void;
}

/**
 * Narrates events as lines for the life of the current scope and returns the step that narrates
 * one event. Piped output and a terminal with no live region both narrate through it. Each step,
 * and each write by the slow-tree watch, is one synchronous change to the narration, so they
 * never interleave. A payload or notice written through the IO's journal releases the held lines
 * first, and closing the scope writes whatever is still held: a tree that is open when the
 * command ends never settled.
 */
export const startLineNarration = Effect.fnUntraced(function* (
  io: RendererNarrationIO,
  { color, ledger, write }: LineNarrationOptions,
): Effect.fn.Return<(event: LandoEvent) => Effect.Effect<void>, never, Scope.Scope> {
  const narration = new LineNarration(
    ledger,
    (event) => renderLandoLine(event, decorated(io), io.terminalColumns, color),
    (line) => write(`${line}\n`),
  );
  const journal = outputJournalFor(io);
  journal.holdNarration(() => narration.release());
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      narration.release();
      journal.holdNarration(undefined);
    }),
  );
  // Open while a tree may be waiting to turn slow; the watch closes it once it has looked.
  const holding = yield* Latch.make();
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      while (true) {
        const slowAt = narration.nextSlowAt();
        if (slowAt === undefined) {
          yield* holding.await;
          holding.closeUnsafe();
          continue;
        }
        yield* Effect.sleep(Math.max(0, slowAt - (yield* Clock.currentTimeMillis)));
        narration.releaseSlow(yield* Clock.currentTimeMillis);
      }
    }),
  );
  return (event) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      narration.consume(event, now);
      if (narration.nextSlowAt() !== undefined) holding.openUnsafe();
    });
});
