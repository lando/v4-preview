import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { provenanceOf } from "@lando/landofile/provenance";
import { applyToolingDefaults } from "@lando/landofile/tooling-defaults";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import type { LoadScopedLandofile, ToolingTaskShape, ValidationIssuePath } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import {
  type DecideProjectApproval,
  confirmProjectHostApproval,
  missingProjectApproval,
  requireProjectApproval,
} from "./authorize.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

type ToolingLocation = { readonly file: string; readonly path: ValidationIssuePath };
interface ProjectToolingRequest {
  readonly appRoot: string;
  readonly task: ToolingTaskShape;
  readonly name: string;
  readonly locate: (path: ValidationIssuePath) => ToolingLocation;
}

type ProjectToolingApproval = (
  input: ProjectToolingRequest & { readonly force?: boolean },
) => Effect.Effect<void, HostApprovalRequiredError>;

export const requireProjectTooling = Context.Reference<ProjectToolingApproval | undefined>(
  "@lando/engine/requireProjectTooling",
  { defaultValue: () => undefined },
);

const coveredSites = ({ task, name, locate }: ProjectToolingRequest, force: boolean) => {
  const root = ["tooling", name] as const;
  const items = [];
  if (task.disabled && !force) return [];
  if (task.service === ":host" && task.cmd !== undefined) {
    items.push({ kind: "tooling-command", ...locate([...root, "cmd"]) });
  }
  for (const [index, step] of (task.cmds ?? []).entries()) {
    if ((typeof step === "string" ? task.service : (step.service ?? task.service)) !== ":host") continue;
    items.push({ kind: "tooling-command", ...locate([...root, "cmds", index]) });
  }
  for (const [variableName, variable] of Object.entries(task.vars ?? {})) {
    if (typeof variable !== "object" || (variable.service ?? task.service) !== ":host") continue;
    items.push({ kind: "tooling-var", ...locate([...root, "vars", variableName, "sh"]) });
  }
  if (force && items.length === 0) items.push({ kind: "tooling-command", ...locate(root) });
  return items;
};

export const denyProjectTooling: ProjectToolingApproval = (input) => {
  const [first, ...rest] = coveredSites(input, input.force === true);
  return first === undefined
    ? Effect.void
    : Effect.fail(missingProjectApproval(input.appRoot, [first, ...rest]));
};

const requireCoveredTooling = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  input: ProjectToolingRequest,
  options: {
    readonly explicit?: true;
    readonly explicitRoot?: string;
    readonly decide?: DecideProjectApproval;
    readonly force?: boolean;
  },
) {
  const [first, ...rest] = coveredSites(input, options.force === true);
  if (first === undefined) return;
  const items = [first, ...rest] as const;
  const root = Effect.tryPromise(() => realpath(input.appRoot));
  yield* Effect.gen(function* () {
    const canonicalRoot = yield* root;
    const refused = new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items,
      message: "The project root changed while reviewing host tooling.",
      remediation: "Review the task from the current project and retry.",
    });
    const store = yield* makeHostApprovalStore(stateStore);
    yield* requireProjectApproval(
      store,
      {
        canonicalRoot,
        scope: `tooling:${input.name}`,
        digest: coveredContentDigest("tooling", [input.name, input.task]),
        items,
        verifyUnchanged: Effect.flatMap(root, (current) =>
          current === canonicalRoot ? Effect.void : Effect.fail(refused),
        ),
      },
      options.explicit === true || options.explicitRoot === canonicalRoot
        ? () => Effect.succeed(true)
        : (options.decide ?? confirmProjectHostApproval),
    );
  }).pipe(
    mapFailures((error) =>
      error._tag === "HostApprovalRequiredError"
        ? error
        : new HostApprovalRequiredError({
            appRoot: input.appRoot,
            items,
            message: "Lando could not verify this project's host tooling approval.",
            remediation: "Check the project and approval store permissions and retry.",
          }),
    ),
  );
});

export const projectToolingApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectTooling,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      return (input) =>
        requireCoveredTooling(stateStore, input, {
          ...(explicitRoot === undefined ? {} : { explicitRoot }),
          ...(decide === undefined ? {} : { decide }),
          ...(input.force === undefined ? {} : { force: input.force }),
        });
    }),
  );

export const admitProjectTooling = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const { appRoot } = landofile.context;
  const provenance = provenanceOf(landofile);
  const landofilePath = provenance?.landofilePath ?? join(appRoot, ".lando.yml");
  const document = landofile.document;
  const tasks = applyToolingDefaults(document.tooling, document.toolingDefaults) ?? {};
  const stateStore = yield* StateStore;
  const files = new Set<string>();
  for (const [name, task] of Object.entries(tasks)) {
    const request = {
      appRoot,
      name,
      task,
      locate: (path: ValidationIssuePath) => {
        const source = provenance && valueOriginAt(provenance.origins, path).source;
        return source === undefined
          ? { file: landofilePath, path }
          : { file: source.file, path: source.path };
      },
    };
    const items = coveredSites(request, false);
    if (items.length === 0) continue;
    yield* requireCoveredTooling(stateStore, request, { explicit: true });
    for (const { file } of items) files.add(file);
  }
  return [...files];
});
