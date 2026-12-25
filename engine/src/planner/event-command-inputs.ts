import { bindToolingInput, takeNamedConsent } from "@lando/landofile/tooling-input";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import type { ToolingInputError } from "@lando/sdk/errors";
import {
  type EventStep,
  type ToolingTaskShape,
  type ValidationIssuePath,
  suggestionForUnknownKey,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { type EventCommandInputSpec, eventCommandInputErrors } from "../commands/event-command-input.ts";
import { recordedCommandInputs } from "../composition.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { compileEventStepLeaf } from "../tooling/step-compiler.ts";
import type { ToolingCommandStepLeaf } from "../tooling/step-program.ts";

export type InputReason = "unknown-input" | "missing-input" | "input-type" | "input-option" | "raw-input";

/** Input that a `command:` step gives its command and the command refuses. */
export interface EventInputFinding {
  readonly reason: InputReason;
  /** Relative to the step. */
  readonly path: ValidationIssuePath;
  readonly target: string;
  readonly message: string;
  readonly suggestion: string;
}

/** What the commands these steps name accept, for each command that says so without loading its module. */
export const readEventCommandInputs = Effect.fnUntraced(function* (
  steps: Iterable<EventStep>,
): Effect.fn.Return<ReadonlyMap<string, EventCommandInputSpec>> {
  const ids = new Set(
    Array.from(steps, (step, index) => compileEventStepLeaf(step, index)).flatMap((leaf) =>
      leaf.kind === "command" ? [leaf.command] : [],
    ),
  );
  if (ids.size === 0) return new Map();
  const graph = Option.getOrUndefined(yield* Effect.serviceOption(PluginContributionGraph));
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const plugins = new Map(
    (graph?.commands ?? []).flatMap(({ id, pluginName, source }) => {
      if (!ids.has(id)) return [];
      const plugin = graph?.plugins.find(
        ({ manifest, source: from }) => manifest.name === pluginName && from === source,
      );
      return [
        [
          id,
          {
            pluginName,
            bundled: source === "bundled",
            ...(plugin?.implementation === undefined || plugin.implementationStable === false
              ? {}
              : { implementation: plugin.implementation }),
          },
        ] as const,
      ];
    }),
  );
  return yield* Effect.promise(() =>
    recordedCommandInputs({ ids: [...ids], plugins, cacheRoot: paths?.roots.userCacheRoot }),
  );
});

const REASONS: Readonly<Record<string, InputReason>> = {
  unknown: "unknown-input",
  required: "missing-input",
  type: "input-type",
  option: "input-option",
  strict: "raw-input",
};

/**
 * Findings for a built-in or plugin command, from the same check its run makes. `hidden` holds the
 * paths, relative to the step, that did not load or that an expression fills in when the step runs.
 */
export const commandInputFindings = (
  spec: EventCommandInputSpec,
  leaf: ToolingCommandStepLeaf,
  hidden: ReadonlyArray<ValidationIssuePath>,
): ReadonlyArray<EventInputFinding> => {
  const whole = (part: string) =>
    hidden.some((path) => path.length === 0 || (path.length === 1 && path[0] === part));
  const part = (kind: "flag" | "arg") => (kind === "flag" ? "flags" : "args");
  return eventCommandInputErrors(
    spec,
    {
      flags: whole("flags") ? undefined : leaf.flags,
      args: whole("args") ? undefined : leaf.args,
      raw: hidden.some(([field]) => field === undefined || field === "raw") ? undefined : leaf.raw,
    },
    (kind, field) => hidden.some((path) => path[0] === part(kind) && path[1] === field),
  ).flatMap(({ reason, kind, field, message, remediation }) => {
    const known = REASONS[reason];
    if (known === undefined) return [];
    return [
      {
        reason: known,
        path: known === "raw-input" ? ["raw"] : [part(kind), field],
        target: known === "raw-input" ? spec.id : field,
        message,
        suggestion: remediation,
      },
    ];
  });
};

const taskFinding = (
  error: ToolingInputError,
  leaf: ToolingCommandStepLeaf,
  declared: { readonly flags: ReadonlyArray<string>; readonly args: ReadonlyArray<string> },
): EventInputFinding => {
  const { field, message, remediation } = error;
  if (field === undefined)
    return {
      ...(leaf.raw.length > 0
        ? { reason: "raw-input" as const, path: ["raw"] }
        : { reason: "unknown-input" as const, path: ["args"] }),
      target: leaf.command,
      message,
      suggestion: remediation,
    };
  const part =
    field === "yes" || declared.flags.includes(field)
      ? "flags"
      : declared.args.includes(field) || !Object.hasOwn(leaf.flags, field)
        ? "args"
        : "flags";
  const supplied = Object.hasOwn(leaf[part], field);
  const known = field === "yes" || declared[part].includes(field);
  const value = leaf[part][field];
  return {
    reason: !known
      ? "unknown-input"
      : !supplied
        ? "missing-input"
        : typeof value === "string"
          ? "input-option"
          : "input-type",
    path: [part, field],
    target: field,
    message,
    suggestion: (known ? undefined : suggestionForUnknownKey(field, declared[part])) ?? remediation,
  };
};

/** The first input the run of a tooling task refuses. It is only judged when the file shows all of it. */
export const taskInputFindings = (
  name: string,
  task: ToolingTaskShape,
  leaf: ToolingCommandStepLeaf,
): ReadonlyArray<EventInputFinding> => {
  const normalized = Result.getOrUndefined(normalizeToolingTask(name, task));
  if (normalized === undefined) return [];
  const { input } = normalized;
  const bound = Result.flatMap(takeNamedConsent(normalized, leaf.flags), ({ flags }) =>
    bindToolingInput(normalized, input, {
      _tag: "NamedMaps",
      flags,
      args: leaf.args,
      passthroughArgv: leaf.raw,
    }),
  );
  return Result.isSuccess(bound)
    ? []
    : [
        taskFinding(bound.failure, leaf, {
          flags: input.flags.map((flag) => flag.name),
          args: input.args.map((arg) => arg.name),
        }),
      ];
};
