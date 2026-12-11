import { Context, type Effect, type Scope } from "effect";

import type { ManagedFileError } from "../errors/index.ts";
import type {
  FileFormat,
  ManagedFile,
  ManagedFilePlan,
  ManagedFileResult,
  PortablePath,
} from "../schema/index.ts";

/** Selects a managed file for `remove` by path, marker/id, format, or base. */
export interface ManagedFileSelector {
  readonly owner?: string;
  readonly id?: string;
  readonly marker?: string;
  readonly format?: FileFormat;
  readonly path?: PortablePath;
  readonly base?: string;
}

/** Options for `apply`. */
export interface ManagedFileApplyOptions {
  readonly force?: boolean;
}

/**
 * The single chokepoint for Lando-owned writes into the user's working tree.
 * Handles atomic file creation/updates with ownership markers and fenced block
 * splicing. Available at bootstrap level `minimal` and host/test-overridable.
 */
export class ManagedFileService extends Context.Service<
  ManagedFileService,
  {
    readonly plan: (files: ReadonlyArray<ManagedFile>) => Effect.Effect<ManagedFilePlan, ManagedFileError>;
    readonly apply: (
      files: ReadonlyArray<ManagedFile>,
      opts?: ManagedFileApplyOptions,
    ) => Effect.Effect<ManagedFileResult, ManagedFileError, Scope.Scope>;
    readonly remove: (selector: ManagedFileSelector) => Effect.Effect<ManagedFileResult, ManagedFileError>;
  }
>()("@lando/core/ManagedFileService") {}
