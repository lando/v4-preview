import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import type { ManagedFileTransactionGuard, StateStoreShape } from "@lando/sdk/services";
import type { SourceTransports } from "@lando/source-acquisition";
import type { Context, Effect } from "effect";

/**
 * Runtime ports for Landofile resolution. Remote acquisition goes through
 * `sources` (injected transports); landofile builds a SourceStore per walk.
 */
export interface LandofileRuntimePorts {
  readonly resolveUserCacheRoot: () => string;
  readonly resolveUserIncludesDir: () => string;
  /** Base transports for makeSourceStore; test deps may override individual members. */
  readonly sources: SourceTransports;
  /**
   * What git does with each absolute file path under `root`. A path git does not report, or
   * every path when git is unavailable, maps to nothing; callers treat that as unknown.
   */
  readonly gitFileStates?: (
    root: string,
    files: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, GitFileState>>;
}

/** `tracked` is in the index; `untracked` would be added by `git add -A`; `ignored` never is. */
export type GitFileState = "tracked" | "untracked" | "ignored";

export interface TemplateEngineInputs {
  readonly modules: ReadonlyArray<LandoPluginModule>;
  readonly context?: TemplateRenderContext;
}

export interface LandofileRuntimeInputs {
  /** Read cached include snapshots without acquiring or publishing new sources or lock pins. */
  readonly readOnly?: boolean;
  readonly transactionGuard?: Context.Service.Shape<typeof ManagedFileTransactionGuard>;
  readonly stateStore?: StateStoreShape;
  readonly ports: LandofileRuntimePorts;
  readonly templates: TemplateEngineInputs;
}

export type LandofileEvaluationInputs = Pick<LandofileRuntimeInputs, "ports" | "templates" | "stateStore">;
