import { resolve } from "node:path";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer, RuntimeCwd } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildInspectionDocument, renderInspection } from "./render.ts";
import { WorkflowInspection } from "./schema.ts";

export const spec = {
  id: "github-actions:list",
  namespace: "github-actions",
  bootstrap: "minimal",
  strict: true,
  flags: {
    root: { type: "string", description: "Repository directory (defaults to invocation working directory)." },
    workflow: {
      type: "string",
      description: "Exact .github/workflows/<filename>.yml or .yaml path; no glob patterns.",
    },
  },
  resultSchema: WorkflowInspection,
  run: Effect.fnUntraced(function* (input) {
    const cwd = yield* RuntimeCwd;
    const root = typeof input.flags.root === "string" ? resolve(cwd, input.flags.root) : cwd;
    const module = yield* Effect.promise(() => import("./list.ts"));
    return yield* module.listWorkflowsFromInput({
      root,
      ...(input.flags.workflow === undefined ? {} : { workflow: input.flags.workflow }),
    });
  }),
  completion: () => ({ ok: true, exitCode: 0 }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildInspectionDocument(result), {
      plain: renderInspection(result),
    });
  }),
} as const satisfies ExecutableCommandSpec<WorkflowInspection>;
