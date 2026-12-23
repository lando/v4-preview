import { requiresProvider } from "@lando/landofile/tooling-normalize";
import type {
  AppPlan,
  ToolingInputRevision,
  ToolingInvocationInput,
  ToolingTaskShape,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { resolveConnectionClientTask } from "../planner/connection-client-task.ts";
import { toolingSourcePathForPlan } from "../planner/effective-tooling.ts";
import { invocationAuthorityForPlan, sitesUnder } from "../planner/invocation-authority.ts";

import { inlineScratchInvocation } from "../services/event-command-executor.ts";
import { EventInvocationSignal } from "./event-invocation.ts";
import { runBracketedInvocations } from "./tooling-bracket.ts";
import { explicitToolingConsent } from "./tooling-consent.ts";
import { prepareToolingInvocation } from "./tooling-prepare.ts";

export interface EventToolingInvocation {
  readonly plan: AppPlan;
  readonly name: string;
  readonly task: ToolingTaskShape;
  readonly input: ToolingInvocationInput;
  readonly expectedInputRevision?: ToolingInputRevision;
  /** The step's own `flags: { yes: true }`; the outer command's answer is never passed here. */
  readonly yes?: boolean;
}

/**
 * Runs a canonical `app:<task>` command reached from an event `command:` step.
 *
 * This is a second top-level tooling entry point, so it brackets `pre-<task>`/`post-<task>`
 * exactly like a direct CLI run. Re-entering the event that invoked it is rejected by the
 * active-frame guard rather than recursing. The authored `arguments` declaration is kept so
 * a task that refuses positionals still refuses them here.
 */
export const runEventToolingCommand = Effect.fnUntraced(function* (input: EventToolingInvocation) {
  const { plan, name, task } = input;
  const signal = yield* EventInvocationSignal;
  const scratch = yield* inlineScratchInvocation(plan);
  const client = yield* resolveConnectionClientTask({
    plan,
    name,
    task,
    sites: sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], ["tooling", name]),
  });
  const options = {
    name,
    lookupKey: name,
    task: client.task,
    input: input.input,
    ...explicitToolingConsent(input.yes),
    ...(scratch === undefined ? {} : { agentEnvAllowlist: scratch.agentEnvAllowlist }),
    ...(input.expectedInputRevision === undefined
      ? {}
      : { expectedInputRevision: input.expectedInputRevision }),
    cwd: String(plan.root),
    ...(signal === undefined ? {} : { signal }),
    source: {
      path: toolingSourcePathForPlan(plan, name),
      task: name,
    },
  };
  return yield* prepareToolingInvocation({ plan, options, sites: client.sites }).pipe(
    Effect.flatMap((compiled) =>
      runBracketedInvocations({
        plan,
        tool: name,
        lookupKey: name,
        bracketService: compiled.bracketService,
        invocations: compiled.invocations,
        authorizeHost: compiled.authorizeHost,
        requiresProvider: requiresProvider(compiled.normalized),
        redactionTokens: compiled.redactionTokens,
        ...(signal === undefined ? {} : { signal }),
      }),
    ),
  );
});
