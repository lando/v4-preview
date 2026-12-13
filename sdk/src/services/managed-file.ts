import { Context, type Effect, type Scope } from "effect";

import type { ManagedFileError } from "../errors/index.ts";
import type { ManagedFile, ManagedFilePlan, ManagedFileResult, PortablePath } from "../schema/index.ts";

/** Selects managed files for `remove` by target path(s), optional owner/id filter, and base. */
export interface ManagedFileSelector {
  readonly owner?: string;
  readonly id?: string;
  readonly path?: PortablePath;
  readonly paths?: ReadonlyArray<PortablePath>;
  readonly marker?: string;
  readonly base?: string;
}

/** Options for `apply`. `force` overrides a detected conflict (back up then update). */
export interface ManagedFileApplyOptions {
  readonly force?: boolean;
}

/**
 * The single chokepoint for Lando-owned writes into the user's working tree.
 * Encodes content, applies self-describing ownership markers or fenced blocks,
 * enforces owner isolation, and refuses to silently clobber user edits.
 * Available at bootstrap level `minimal`, host/test-overridable, not a plugin
 * contribution surface.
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
