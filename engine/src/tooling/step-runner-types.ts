import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import type { EventData } from "@lando/landofile/event-host-data";
import type {
  ConfigExpressionError,
  LandofileExpressionParseError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import type { ExpressionContext, LandofileExpressionEvaluationError } from "@lando/sdk/expressions";
import type { PortablePath } from "@lando/sdk/schema";
import type { Effect } from "effect";

import type { ToolingStepLeaf } from "./step-program.ts";

interface ResolvedLeafBase {
  readonly authoredIndex: number;
  readonly source?: "host" | "project";
  readonly silent: boolean;
  readonly ignoreError: boolean;
}

export interface ResolvedToolingCmdStepLeaf extends ResolvedLeafBase {
  readonly kind: "cmd";
  readonly command: string;
  readonly service?: string;
  readonly serviceSite?: InvocationProgram[number];
  readonly env?: import("@lando/sdk/schema").Environment;
  readonly user?: string;
  readonly dir?: PortablePath;
  readonly ephemeral?: true;
}

export interface ResolvedToolingTaskStepLeaf extends ResolvedLeafBase {
  readonly kind: "task";
  readonly task: string;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly flags?: { readonly yes?: boolean };
  /** Set when any part of the task runs on the host: what only its `LANDO_EVENT_` variables may read. */
  readonly eventData?: EventData;
}

export interface ResolvedToolingCommandStepLeaf extends ResolvedLeafBase {
  readonly kind: "command";
  readonly command: string;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly raw: ReadonlyArray<string>;
}

export type ResolvedToolingStepLeaf =
  | ResolvedToolingCmdStepLeaf
  | ResolvedToolingTaskStepLeaf
  | ResolvedToolingCommandStepLeaf;

export interface ToolingStepPresentation<A> {
  readonly leaf: ResolvedToolingStepLeaf;
  readonly context: ExpressionContext;
  readonly result: A;
}

export interface ToolingStepRunners<E, A> {
  readonly runCmd: (leaf: ResolvedToolingCmdStepLeaf, context: ExpressionContext) => Effect.Effect<A, E>;
  readonly runTask: (leaf: ResolvedToolingTaskStepLeaf, context: ExpressionContext) => Effect.Effect<A, E>;
  readonly runCommand: (
    leaf: ResolvedToolingCommandStepLeaf,
    context: ExpressionContext,
  ) => Effect.Effect<A, E>;
  /** True for a run of the step already reported as skipped; `context.key` names its `for` item. */
  readonly skips?: (leaf: ToolingStepLeaf, context: ExpressionContext) => boolean;
  readonly present: (presentation: ToolingStepPresentation<A>) => Effect.Effect<void, E>;
  readonly mapLeafError?: (leaf: ToolingStepLeaf, error: unknown) => E;
}

export type ToolingStepExpressionError =
  | ToolingCompileError
  | ConfigExpressionError
  | LandofileExpressionParseError
  | LandofileExpressionEvaluationError;
