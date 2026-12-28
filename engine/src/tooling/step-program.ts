import type { InvocationProgram, InvocationSite } from "@lando/landofile/compiled-sites";
import type { ExpressionContext } from "@lando/sdk/expressions";
import type { EventCommandInputValue, EventForSelector, ToolingVarLiteral } from "@lando/sdk/schema";

export type ToolingStepCondition = boolean | string | InvocationSite;

interface ToolingStepLeafBase {
  readonly authoredIndex: number;
  readonly source?: "host" | "project";
  readonly condition?: ToolingStepCondition;
  readonly silent: boolean;
  readonly ignoreError: boolean;
  readonly invocationSites?: InvocationProgram;
  /** The step's `for` reads the event, so its `item` and `key` are event data. */
  readonly loopReadsEvent?: true;
}

export interface ToolingCmdStepLeaf extends ToolingStepLeafBase {
  readonly kind: "cmd";
  readonly command: string;
  readonly service?: string;
  readonly env?: import("@lando/sdk/schema").Environment;
  readonly user?: string;
  readonly dir?: string;
  /** Runs in a one-off container of the service instead of exec in its running container. */
  readonly ephemeral?: true;
}

export interface ToolingTaskStepLeaf extends ToolingStepLeafBase {
  readonly kind: "task";
  readonly task: string;
  readonly vars?: Readonly<Record<string, ToolingVarLiteral>>;
  /** Consent this step carries for a destructive task. */
  readonly flags?: { readonly yes?: boolean };
}

export interface ToolingCommandStepLeaf extends ToolingStepLeafBase {
  readonly kind: "command";
  readonly command: string;
  /** Scalar literals or homogeneous scalar arrays for repeatable target inputs. */
  readonly flags: Readonly<Record<string, EventCommandInputValue>>;
  readonly args: Readonly<Record<string, EventCommandInputValue>>;
  readonly raw: ReadonlyArray<string>;
}

export type ToolingStepLeaf = ToolingCmdStepLeaf | ToolingTaskStepLeaf | ToolingCommandStepLeaf;

export type ToolingStepSelector =
  | { readonly kind: "list"; readonly values: ReadonlyArray<ToolingVarLiteral> }
  | { readonly kind: "var"; readonly name: string }
  | {
      readonly kind: "matrix";
      readonly axes: ReadonlyArray<readonly [name: string, values: ReadonlyArray<ToolingVarLiteral>]>;
    };

export interface ToolingStepLeafNode {
  readonly kind: "leaf";
  readonly authoredIndex: number;
  readonly leaf: ToolingStepLeaf;
}

export interface ToolingStepDeferNode {
  readonly kind: "defer";
  readonly authoredIndex: number;
  readonly leaf: ToolingStepLeaf;
}

export interface ToolingStepForNode {
  readonly kind: "for";
  readonly authoredIndex: number;
  readonly selector: ToolingStepSelector;
  readonly body: ToolingStepLeafNode | ToolingStepDeferNode;
  readonly selectorInvocation?: { readonly value: EventForSelector; readonly sites: InvocationProgram };
}

export type ToolingStepNode = ToolingStepLeafNode | ToolingStepDeferNode | ToolingStepForNode;

export interface ToolingStepProgram {
  readonly nodes: ReadonlyArray<ToolingStepNode>;
}

export interface ToolingStepIteration {
  readonly context: ExpressionContext;
  readonly item: unknown;
  readonly key: string | number;
}
