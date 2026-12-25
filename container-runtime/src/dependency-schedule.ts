import { Deferred, Effect, Graph, Semaphore } from "effect";

export interface ScheduleEdge {
  /** Node id that must settle first. */
  readonly predecessor: string;
  /** Node id that waits. */
  readonly dependent: string;
  /** When true, a failed/blocked predecessor blocks the dependent. When false, the dependent runs once the predecessor settles, whatever its outcome. */
  readonly required: boolean;
}

export interface ScheduleNode<A> {
  readonly id: string;
  readonly value: A;
}

export interface ScheduleGraph<A> {
  readonly nodes: ReadonlyArray<ScheduleNode<A>>;
  readonly edges: ReadonlyArray<ScheduleEdge>;
}

export type ScheduleOutcome = "succeeded" | "failed" | "blocked";

export type ScheduleResult =
  | { readonly _tag: "Cycle"; readonly edges: ReadonlyArray<string> }
  | { readonly _tag: "Settled"; readonly outcomes: ReadonlyMap<string, ScheduleOutcome> };

export interface ScheduleHandlers<A, E, R> {
  /**
   * Runs one node. `blockedBy` lists ids of REQUIRED predecessors that did not succeed
   * (empty when the node is free to do its real work). The handler decides what a blocked
   * node means for its surface and returns the resulting outcome; the scheduler never
   * invents events or errors of its own.
   */
  readonly run: (
    node: ScheduleNode<A>,
    blockedBy: ReadonlyArray<string>,
  ) => Effect.Effect<ScheduleOutcome, E, R>;
  /** Max handlers running at once. Defaults to 1 (fully sequential). */
  readonly concurrency?: number;
}

type Prerequisite = {
  readonly id: string;
  readonly required: boolean;
  readonly settled: Deferred.Deferred<ScheduleOutcome>;
};

type ScheduledNode<A> = {
  readonly node: ScheduleNode<A>;
  readonly settled: Deferred.Deferred<ScheduleOutcome>;
  readonly predecessors: Prerequisite[];
};

export const runDependencySchedule = Effect.fnUntraced(function* <A, E, R>(
  graph: ScheduleGraph<A>,
  handlers: ScheduleHandlers<A, E, R>,
): Effect.fn.Return<ScheduleResult, E, R> {
  const nodes = new Map<string, { readonly index: Graph.NodeIndex; readonly entry: ScheduledNode<A> }>();
  const pending = Graph.beginMutation(
    Graph.directed<ScheduledNode<A>, ScheduleEdge>((mutable) => {
      for (const node of graph.nodes) {
        if (nodes.has(node.id)) continue;
        const entry = { node, settled: Deferred.makeUnsafe<ScheduleOutcome>(), predecessors: [] };
        nodes.set(node.id, { index: Graph.addNode(mutable, entry), entry });
      }
      for (const edge of graph.edges) {
        const source = nodes.get(edge.predecessor);
        const target = nodes.get(edge.dependent);
        if (source !== undefined && target !== undefined) {
          target.entry.predecessors.push({
            id: edge.predecessor,
            required: edge.required,
            settled: source.entry.settled,
          });
          Graph.addEdge(mutable, source.index, target.index, edge);
        }
      }
    }),
  );

  // Walk the graph without running handlers. Retain the stable topological reporting order,
  // and the cycle's residual edges (including its blocked tail) if preflight fails.
  const ordered: ScheduledNode<A>[] = [];
  while (Graph.nodeCount(pending) > 0) {
    const ready = [...Graph.entries(Graph.nodes(pending))]
      .filter(([index]) => Graph.inDegree(pending, index) === 0)
      .sort(([, left], [, right]) => left.node.id.localeCompare(right.node.id));

    if (ready.length === 0) {
      return {
        _tag: "Cycle",
        edges: [...Graph.values(Graph.edges(pending))]
          .map((edge) => edge.data)
          .map(({ predecessor, dependent }) => `${dependent} -> ${predecessor}`),
      };
    }

    for (const [index, entry] of ready) {
      ordered.push(entry);
      Graph.removeNode(pending, index);
    }
  }

  const concurrency = Math.max(1, handlers.concurrency ?? 1);
  const permits = yield* Semaphore.make(concurrency);
  const results = yield* Effect.forEach(
    ordered,
    ({ node, settled, predecessors }) =>
      Effect.gen(function* () {
        const blockedBy: string[] = [];
        for (const predecessor of predecessors) {
          const outcome = yield* Deferred.await(predecessor.settled);
          if (predecessor.required && outcome !== "succeeded") blockedBy.push(predecessor.id);
        }
        // Waiting for a predecessor must not consume a handler permit.
        const outcome = yield* permits.withPermit(Effect.suspend(() => handlers.run(node, blockedBy)));
        yield* Deferred.succeed(settled, outcome);
        return [node.id, outcome] as const;
      }),
    { concurrency: concurrency === 1 ? 1 : "unbounded" },
  );
  return { _tag: "Settled", outcomes: new Map(results) };
});
