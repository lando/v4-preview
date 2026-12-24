import type { ExpressionContext } from "@lando/sdk/expressions";
import type { AppPlan, EventStepPlan, LandofileEventName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { invocationAuthorityForPlan, sitesUnder } from "../planner/invocation-authority.ts";
import { unknownServiceError } from "../tooling/service-target.ts";
import { compileEventStepProgram } from "../tooling/step-compiler.ts";
import { resolveStepServices } from "../tooling/step-runner.ts";

/** One service a step runs in. */
export interface EventStepService {
  /** Undefined when the step names none and the app has no primary service. */
  readonly name: string | undefined;
  /** How to fix the step, set only when it names a service the app does not have. */
  readonly unknown?: string;
}

/**
 * Each different service a project `cmd` step runs in, resolved as the run resolves it: once per
 * `for` item. Undefined when a value it needs is not known yet, so only running the step can tell.
 */
export const eventStepServices = Effect.fnUntraced(function* (
  plan: AppPlan,
  event: LandofileEventName,
  entry: EventStepPlan,
  payload: ExpressionContext["event"],
) {
  const at = ["events", event, entry.sourceIndex];
  const resolved = yield* compileEventStepProgram([entry.step], undefined, [
    {
      authoredIndex: entry.sourceIndex,
      source: entry.source,
      invocationSites: sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], at),
    },
  ]).pipe(
    Effect.flatMap(({ nodes }) => Effect.forEach(nodes, (node) => resolveStepServices(node, payload))),
    // The step reports its own failure when it runs.
    Effect.option,
  );
  if (resolved._tag === "None") return undefined;
  return new Map(
    resolved.value.flat().map(({ service, site }): [string | undefined, EventStepService] => {
      const name = service ?? plan.primaryService;
      if (
        service === undefined ||
        service === ":host" ||
        Object.values(plan.services).some((candidate) => candidate.name === service)
      )
        return [name, { name }];
      const { remediation } = unknownServiceError(
        event,
        { name: service, selection: { path: [...at, "service"], template: site?.template } },
        plan.services,
      );
      return [name, { name, unknown: remediation }];
    }),
  )
    .values()
    .toArray();
});
