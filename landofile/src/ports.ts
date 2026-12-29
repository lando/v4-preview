import type { GitFileState } from "@lando/git/git-file-states";
import type { SnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import type { TemplateRenderContext } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import type { SourceTransports } from "@lando/source-acquisition";
import { Context, type Effect } from "effect";
import type { EnvironmentRead } from "./environment-dependencies.ts";
import type { AuthoredOrigin } from "./provenance.ts";

type AuthorizeProjectGit = (input: {
  readonly appRoot: string;
  readonly url: string;
  readonly authentication: "ssh" | "https-challenge";
  readonly origin: AuthoredOrigin;
}) => Effect.Effect<void, HostApprovalRequiredError>;

export const AuthorizeProjectGitHostAccess = Context.Reference<AuthorizeProjectGit | undefined>(
  "@lando/landofile/AuthorizeProjectGitHostAccess",
  { defaultValue: () => undefined },
);

export const AuthorizeProjectEnvironment = Context.Reference<
  | ((input: {
      readonly appRoot: string;
      readonly reads: readonly EnvironmentRead[];
    }) => Effect.Effect<void, HostApprovalRequiredError>)
  | undefined
>("@lando/landofile/AuthorizeProjectEnvironment", { defaultValue: () => undefined });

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

export type { GitFileState } from "@lando/git/git-file-states";

export interface TemplateEngineInputs {
  readonly modules: ReadonlyArray<LandoPluginModule>;
  readonly context?: TemplateRenderContext;
}

export interface LandofileRuntimeInputs {
  /** Read cached include snapshots without acquiring or publishing new sources or lock pins. */
  readonly readOnly?: boolean;
  readonly snapshotBoundary?: SnapshotBoundary;
  readonly stateStore?: StateStoreShape;
  readonly ports: LandofileRuntimePorts;
  readonly templates: TemplateEngineInputs;
}

export type LandofileEvaluationInputs = Pick<LandofileRuntimeInputs, "ports" | "templates" | "stateStore">;
