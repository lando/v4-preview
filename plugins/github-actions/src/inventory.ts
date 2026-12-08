import { Effect } from "effect";
import { WorkflowAcquisition } from "./acquisition.ts";
import { diagnostic, limits, location } from "./diagnostics.ts";
import type { InspectedWorkflow, ListWorkflowsOptions, WorkflowDiagnostic } from "./inspection-schema.ts";

export type InventoryEntry =
  | { readonly status: "read"; readonly name: string; readonly content: string }
  | {
      readonly status: "failed" | "uninspected";
      readonly name: string;
      readonly diagnostic: WorkflowDiagnostic;
    };

/** The report row for a workflow that was discovered but could not be read. */
export const unreadWorkflow = (
  entry: Exclude<InventoryEntry, { readonly status: "read" }>,
): InspectedWorkflow => ({
  source: location(entry.name),
  status: entry.status,
  triggers: [],
  jobs: [],
  diagnostics: [entry.diagnostic],
  diagnosticsTruncated: false,
});

/** Discover and read every selected workflow within the aggregate read budget, in path order. */
export const readInventory = Effect.fn("GithubActions.readInventory")(function* (
  options: ListWorkflowsOptions,
) {
  const acquisition = yield* WorkflowAcquisition;
  const inventory = yield* acquisition.discover(options);
  const entries: InventoryEntry[] = [];
  let remaining = limits.aggregateBytes;
  for (const name of inventory.names) {
    if (remaining === 0) {
      entries.push({
        status: "uninspected",
        name,
        diagnostic: diagnostic("aggregate-limit", location(name)),
      });
      continue;
    }
    const acquired = yield* acquisition.read(inventory, name, remaining);
    remaining = Math.max(0, remaining - acquired.bytes);
    switch (acquired.status) {
      case "read":
        entries.push({ status: "read", name, content: acquired.content });
        break;
      case "failed":
        entries.push({
          status: acquired.diagnostic.code === "aggregate-limit" ? "uninspected" : "failed",
          name,
          diagnostic: acquired.diagnostic,
        });
        break;
      default: {
        const exhaustive: never = acquired;
        return exhaustive;
      }
    }
  }
  return entries;
});
