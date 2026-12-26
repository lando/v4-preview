import type { AppPlan } from "@lando/sdk/schema";
import { Context, Effect } from "effect";

// Nested event commands inherit the same source policy, scoped to this scratch alone.
export const InlineScratchInvocation = Context.Reference<AppPlan | undefined>(
  "@lando/engine/InlineScratchInvocation",
  { defaultValue: () => undefined },
);

export const inlineScratchInvocation = (plan: AppPlan) =>
  Effect.map(InlineScratchInvocation, (current) =>
    current?.id === plan.id && current.root === plan.root ? current : undefined,
  );

export interface EventCommandExecutorInput {
  readonly command: string;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argv: ReadonlyArray<string>;
  readonly cwd: string;
  readonly silent?: boolean;
  readonly plan?: AppPlan;
  readonly redactionTokens?: ReadonlyArray<string>;
}

interface EventCommandExecutorResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class EventCommandExecutor extends Context.Service<
  EventCommandExecutor,
  {
    readonly validate?: (input: EventCommandExecutorInput) => Effect.Effect<void, unknown>;
    readonly run: (input: EventCommandExecutorInput) => Effect.Effect<EventCommandExecutorResult, unknown>;
  }
>()("@lando/engine/EventCommandExecutor") {}
