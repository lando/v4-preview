import { sitesUnder } from "@lando/landofile/compiled-sites";
import { stepNamesHost } from "@lando/landofile/host-code";
import type { ToolingCompileError } from "@lando/sdk/errors";
import type { ExpressionContext } from "@lando/sdk/expressions";
import {
  type AppPlan,
  type EventStepPlan,
  type LandofileEventName,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { hostByExpressionError } from "../tooling/event-errors.ts";
import { serviceNames, unknownServiceError } from "../tooling/service-target.ts";
import { compileEventStepProgram } from "../tooling/step-compiler.ts";
import { resolveStepServices } from "../tooling/step-runner.ts";

/** One service a step runs in, or why Lando can't use what it names. */
export type EventStepService =
  /** `name` is undefined when the step names none and the app has no primary service. */
  | { readonly kind: "known"; readonly name: string | undefined }
  | { readonly kind: "unknown"; readonly name: string; readonly remediation: string }
  /** The authored `service` text, and each different reason Lando can't use it. Neither is redacted. */
  | {
      readonly kind: "unresolved";
      readonly expression: string;
      readonly reasons: readonly string[];
      readonly remediation: string;
      /** Set when an expression picked `:host`, which must stop the event before its first step. */
      readonly refusal?: ToolingCompileError;
    };

/**
 * Each different service a project `cmd` step runs in, resolved as the run resolves it, with the
 * `for` items that run there. Undefined when the step doesn't compile, which its own run reports.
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
    Effect.option,
  );
  if (resolved._tag === "None") return undefined;
  const refusal =
    entry.source === "project" && !stepNamesHost(entry.step)
      ? hostByExpressionError([...at, "service"])
      : undefined;
  const runs = resolved.value
    .flat()
    .map((run) =>
      refusal !== undefined && Result.isSuccess(run.service) && run.service.success === ":host"
        ? { ...run, service: Result.fail({ field: "service" as const, error: refusal }) }
        : run,
    );
  const unresolved = runs.flatMap(({ key, service }) =>
    Result.isFailure(service) ? [{ key, ...service.failure }] : [],
  );
  const [failure] = unresolved;
  const services = new Map<
    string | undefined,
    { readonly target: EventStepService; readonly items: Set<unknown> }
  >();
  for (const { key, service, site } of runs) {
    if (Result.isFailure(service)) continue;
    const name = service.success ?? plan.primaryService;
    const seen = services.get(name);
    if (seen !== undefined) {
      seen.items.add(key);
      continue;
    }
    const target: EventStepService =
      name === undefined ||
      service.success === undefined ||
      name === ":host" ||
      Object.values(plan.services).some((candidate) => candidate.name === name)
        ? { kind: "known", name }
        : {
            kind: "unknown",
            name,
            remediation: unknownServiceError(
              event,
              { name, selection: { path: [...at, "service"], template: site?.template } },
              plan.services,
            ).remediation,
          };
    services.set(name, { target, items: new Set([key]) });
  }
  if (failure === undefined) return [...services.values()];
  const refused = unresolved.some(({ error }) => error === refusal);
  const path = formatValidationIssuePath([...at, failure.field]);
  const names = [...serviceNames(plan.services), '":host"'].join(", ");
  const { step } = entry;
  const target: EventStepService = {
    kind: "unresolved",
    expression: typeof step !== "string" && "service" in step ? (step.service ?? "") : "",
    reasons: [...new Set(unresolved.map(({ error }) => error.message))],
    ...(refused && refusal !== undefined ? { refusal } : {}),
    remediation:
      refused && refusal?.remediation !== undefined
        ? refusal.remediation
        : failure.field === "for"
          ? `Change ${path} to values Lando can resolve when ${event} runs.`
          : `Change ${path} to one of: ${names}, or to an expression Lando can resolve when ${event} runs.`,
  };
  return [...services.values(), { target, items: new Set<unknown>(unresolved.map(({ key }) => key)) }];
});
