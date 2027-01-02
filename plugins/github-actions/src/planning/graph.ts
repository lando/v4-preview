import { Effect, Graph, Option } from "effect";
import type { LanguageSource } from "../language/errors.ts";
import { jobLimits } from "./compatibility.ts";
import { type PlanningError, planningError } from "./errors.ts";

export interface GraphJob {
  readonly id: string;
  readonly needs: readonly string[];
  readonly source?: LanguageSource;
}
const check = (jobs: readonly GraphJob[], source?: LanguageSource): PlanningError | undefined => {
  if (jobs.length > jobLimits.graph.jobs) return planningError("job-limit", source);
  const ids = new Set<string>();
  for (const job of jobs) {
    if (ids.has(job.id)) return planningError("duplicate-job", job.source ?? source);
    if (job.id.length > jobLimits.graph.idLength || job.needs.length > jobLimits.graph.needs)
      return planningError("job-limit", source);
    ids.add(job.id);
  }
  for (const job of jobs)
    for (const need of job.needs) {
      if (need === job.id) return planningError("self-needs", job.source ?? source);
      if (!ids.has(need)) return planningError("unknown-needs", job.source ?? source);
    }
  return undefined;
};

/** Order jobs so every `needs` entry precedes its dependents; independent jobs keep declared order. */
export const validateJobGraph = (
  jobs: readonly GraphJob[],
  source?: LanguageSource,
): Effect.Effect<readonly string[], PlanningError> => {
  const invalid = check(jobs, source);
  if (invalid !== undefined) return Effect.fail(invalid);
  const indices = new Map<string, Graph.NodeIndex>();
  const graph = Graph.directed<GraphJob, undefined>((mutable) => {
    for (const job of jobs) indices.set(job.id, Graph.addNode(mutable, job));
    for (const job of jobs)
      for (const need of job.needs) {
        const from = indices.get(need);
        const to = indices.get(job.id);
        if (from !== undefined && to !== undefined) Graph.addEdge(mutable, from, to, undefined);
      }
  });
  const cycle = Graph.findCycle(graph);
  if (Option.isSome(cycle)) {
    const members = cycle.value.path.flatMap((index) => Option.toArray(Graph.getNode(graph, index)));
    return Effect.fail(
      planningError(
        "needs-cycle",
        members[0]?.source ?? source,
        members.map((job) => job.id),
      ),
    );
  }
  return Effect.succeed(Array.from(Graph.values(Graph.topo(graph)), (job) => job.id));
};
