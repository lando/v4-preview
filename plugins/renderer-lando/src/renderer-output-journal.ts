import { type RendererNarrationIO, narrationIO } from "@lando/sdk/renderer";

interface LiveRegionOutput {
  readonly commitScrollback: (text: string) => void;
  readonly rememberScrollback: (text: string) => void;
  readonly noteInPlaceOutput?: () => void;
  readonly suspendOutput?: (chunk: string | Uint8Array, write: () => void) => void | Promise<void>;
}

const MAX_RETAINED_CHARACTERS = 256 * 1024;

class RendererOutputJournal {
  readonly #io: RendererNarrationIO;
  #active: LiveRegionOutput | undefined;
  #releaseHeld: (() => void) | undefined;
  #retained: string[] = [];
  #retainedCharacters = 0;

  constructor(io: RendererNarrationIO) {
    this.#io = io;
  }

  /** Resolves after `write` ran; a pending full-tail terminal transition delays it. */
  writeOutput(chunk: string | Uint8Array, write: () => void, terminal: boolean): void | Promise<void> {
    this.#releaseHeld?.();
    if (terminal && this.#active?.suspendOutput !== undefined)
      return this.#active.suspendOutput(chunk, write);
    write();
  }

  /** A notice from outside the narration: what the narration holds is written first. */
  writeStderr(text: string): void {
    this.#releaseHeld?.();
    this.writeNarration(text);
  }

  /** A line the narration itself writes. It must not release the lines that narration holds. */
  writeNarration(text: string): void {
    if (this.#active !== undefined) {
      this.#active.commitScrollback(text);
      return;
    }
    this.#remember(text);
    this.#io.writeStderr(text);
  }

  /** Narration holding lines back registers their release, which runs before any payload or notice. */
  holdNarration(release: (() => void) | undefined): void {
    this.#releaseHeld = release;
  }

  attach(output: LiveRegionOutput): void {
    for (const text of this.#retained) output.rememberScrollback(text);
    this.#retained = [];
    this.#retainedCharacters = 0;
    this.#active = output;
  }

  detach(output: LiveRegionOutput): void {
    if (this.#active === output) this.#active = undefined;
  }

  #remember(text: string): void {
    if (text.length === 0) return;
    this.#retained.push(text);
    this.#retainedCharacters += text.length;
    while (this.#retainedCharacters > MAX_RETAINED_CHARACTERS && this.#retained.length > 0) {
      const removed = this.#retained.shift();
      if (removed !== undefined) this.#retainedCharacters -= removed.length;
    }
  }
}

const journals = new WeakMap<RendererNarrationIO, RendererOutputJournal>();

/** Keyed by the cached narration view, so full service IO and its consumer view share one journal. */
export const outputJournalFor = (io: RendererNarrationIO): RendererOutputJournal => {
  const narration = narrationIO(io);
  const existing = journals.get(narration);
  if (existing !== undefined) return existing;
  const journal = new RendererOutputJournal(narration);
  journals.set(narration, journal);
  return journal;
};
