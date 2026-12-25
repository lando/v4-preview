import type { LandoEvent } from "@lando/sdk/services";
import { absurd } from "effect";

import { type QuietTreeLedger, SLOW_STEP_MS, type TreePresentation } from "./task-tree-quiet.ts";

interface HeldTree {
  readonly openedAt: number;
  readonly lines: string[];
}

/**
 * One-line-per-event narration that holds a task tree's lines until the tree proves worth
 * reading: a step writes output, warns, fails, or finishes work that was not cached, another
 * line is written, or the tree has been open for `SLOW_STEP_MS`. A tree that settles quiet
 * never prints the lines it held. Held trees are written oldest first, so the output is the
 * line stream in event order without the quiet trees.
 */
export class LineNarration {
  readonly #ledger: QuietTreeLedger;
  /** Insertion order is opening order. */
  readonly #held = new Map<string, HeldTree>();
  readonly #render: (event: LandoEvent) => string | null;
  readonly #write: (line: string) => void;

  constructor(
    ledger: QuietTreeLedger,
    render: (event: LandoEvent) => string | null,
    write: (line: string) => void,
  ) {
    this.#ledger = ledger;
    this.#render = render;
    this.#write = write;
  }

  consume(event: LandoEvent, now: number): void {
    const line = this.#render(event);
    const note = this.#ledger.observe(event);
    switch (note.kind) {
      case "none":
        // No open tree owns this line, so it keeps its place in event order: what is held goes first.
        if (line === null) return;
        this.release();
        this.#write(line);
        return;
      case "opened":
        this.#releaseUpTo(note.parentId, true);
        this.#held.set(note.parentId, { openedAt: now, lines: line === null ? [] : [line] });
        return;
      case "child": {
        const held = this.#held.get(note.parentId);
        if (held !== undefined && note.quiet) {
          if (line !== null) held.lines.push(line);
          return;
        }
        this.#releaseUpTo(note.parentId, true);
        if (line !== null) this.#write(line);
        return;
      }
      case "closed":
        if (this.#settle(note.parentId, note.presentation) && line !== null) this.#write(line);
        return;
      default:
        absurd<never>(note);
    }
  }

  /** When the oldest held tree turns slow; undefined while nothing is held. */
  nextSlowAt(): number | undefined {
    const oldest = this.#held.values().next().value;
    return oldest === undefined ? undefined : oldest.openedAt + SLOW_STEP_MS;
  }

  /** Writes the trees held past the threshold: they are slow whatever they go on to report. */
  releaseSlow(now: number): void {
    for (const [parentId, held] of this.#held) {
      if (now - held.openedAt < SLOW_STEP_MS) return;
      this.#flush(parentId, held);
    }
  }

  /** Writes everything held. Output this narration does not own must not overtake it. */
  release(): void {
    for (const [parentId, held] of this.#held) this.#flush(parentId, held);
  }

  /** Applies a finished tree's verdict to the lines it held. Returns whether its completion line is written. */
  #settle(parentId: string, presentation: TreePresentation): boolean {
    switch (presentation) {
      case "hidden":
        // A tree whose lines were already written is finished in the open, not dropped.
        return !this.#held.delete(parentId);
      case "summary":
        this.#releaseUpTo(parentId, false);
        return true;
      case "full":
        this.#releaseUpTo(parentId, true);
        return true;
      default:
        return absurd<never>(presentation);
    }
  }

  /** Writes the held trees opened before `parentId`, then its own lines unless they are dropped. */
  #releaseUpTo(parentId: string, ownLines: boolean): void {
    if (!this.#held.has(parentId)) return;
    for (const [id, held] of this.#held) {
      if (id !== parentId || ownLines) this.#flush(id, held);
      else this.#held.delete(id);
      if (id === parentId) return;
    }
  }

  #flush(parentId: string, held: HeldTree): void {
    this.#held.delete(parentId);
    for (const line of held.lines) this.#write(line);
  }
}
