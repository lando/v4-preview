import { ArchiveFormatError } from "@lando/sdk/errors";
import { VolumeArchiveWalker } from "./volume-archive-walker.ts";

/**
 * Observes an archive passing through and reports why it is unusable once its source ends. The
 * verdict waits for the end so a failed source keeps its own error, and it requires the end marker:
 * tar stops cleanly at a member boundary, so a short archive otherwise looks finished.
 */
export class VolumeArchiveCompleteness {
  readonly #walker: VolumeArchiveWalker;
  readonly #path: string;
  #failure: ArchiveFormatError | undefined;

  constructor(path: string) {
    this.#path = path;
    this.#walker = new VolumeArchiveWalker(path);
  }

  push(chunk: Uint8Array): void {
    if (this.#failure === undefined) this.#observe(() => this.#walker.push(chunk));
  }

  finish(): ArchiveFormatError | undefined {
    if (this.#failure === undefined) this.#observe(() => this.#walker.finish());
    if (this.#failure !== undefined || this.#walker.done) return this.#failure;
    return new ArchiveFormatError({
      message: "Archive ends without its end-of-archive marker.",
      format: "tar",
      archivePath: this.#path,
      remediation: "Recreate the volume archive and retry the transfer.",
    });
  }

  #observe(step: () => void): void {
    try {
      step();
    } catch (cause) {
      if (!(cause instanceof ArchiveFormatError)) throw cause;
      this.#failure = cause;
    }
  }
}
