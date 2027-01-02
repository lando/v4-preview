import { inspectBunShellScripts } from "@lando/landofile/bun-sh-discovery";
import { isTemplated } from "@lando/landofile/host-code";
import { toolingInputRedactionTokens } from "@lando/landofile/tooling-input-redaction";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import { isLandofileOverride, isLandofileReset, isPlainRecord } from "@lando/sdk/landofile";
import type { AppPlanBase, EventStep, EventStepPlan, ToolingTaskShape } from "@lando/sdk/schema";
import {
  collectSensitiveInputTokens,
  isSecretInputName,
  isSecretStructuralName,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";
import { Cause, Effect, Result } from "effect";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { readEventCommandInputs } from "../planner/event-command-inputs.ts";

/**
 * Values a step gives an input declared `sensitive: true`, judged without loading any command
 * module: recorded declarations for built-in and plugin commands, the Landofile's own tooling
 * declarations and script front matter for `app:<task>` steps, and secret-named inputs even where
 * no declaration is known. A non-secret-named sensitive input of a command nothing has recorded
 * yet contributes nothing, and masking every value given to an unknown command would hide
 * ordinary configuration, so that gap stays until the command loads once.
 */

interface CommandStepInput {
  readonly command: string;
  readonly task: boolean;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly raw: readonly unknown[];
}

/** Authored documents wrap replaced values in `!override`; the value inside is what prints. */
const unwrap = (value: unknown): unknown => {
  let current = value;
  while (isLandofileOverride(current)) current = current.value;
  return isLandofileReset(current) ? undefined : current;
};

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => {
  const unwrapped = unwrap(value);
  return isPlainRecord(unwrapped) ? unwrapped : {};
};

const commandStepOf = (step: unknown): CommandStepInput | undefined => {
  const record = unwrap(step);
  if (!isPlainRecord(record)) return undefined;
  const lando = unwrap(record.lando);
  if (typeof lando === "string" && lando.length > 0 && !isTemplated(lando))
    return {
      command: lando,
      task: false,
      flags: recordOf(record.flags),
      args: recordOf(record.args),
      vars: {},
      raw: Array.isArray(unwrap(record.raw)) ? (unwrap(record.raw) as unknown[]) : [],
    };
  const task = unwrap(record.task);
  if (typeof task === "string" && task.length > 0 && !isTemplated(task))
    return {
      command: `app:${task}`,
      task: true,
      flags: recordOf(record.flags),
      args: {},
      vars: recordOf(record.vars),
      raw: [],
    };
  return undefined;
};

/** A document and the `variants[].config` overlays nested in it, each judged like a document. */
const configNodesOf = (document: unknown, seen = new Set<object>()): Record<string, unknown>[] => {
  const record = unwrap(document);
  if (!isPlainRecord(record) || seen.has(record)) return [];
  seen.add(record);
  const nodes = [record];
  const variants = unwrap(record.variants);
  if (Array.isArray(variants))
    for (const variant of variants) {
      const entry = unwrap(variant);
      if (isPlainRecord(entry)) nodes.push(...configNodesOf(entry.config, seen));
    }
  return nodes;
};

/** Steps authored under `events:`/`hostEvents:`, in the document and its variant configs. */
const stepsOfDocument = (document: unknown): unknown[] => {
  const steps: unknown[] = [];
  for (const node of configNodesOf(document))
    for (const field of ["events", "hostEvents"] as const)
      for (const list of Object.values(recordOf(node[field]))) {
        const entries = unwrap(list);
        if (Array.isArray(entries)) steps.push(...entries);
      }
  return steps;
};

/** Tooling declarations by task name; every document and variant config that declares one contributes. */
const toolingOfDocuments = (
  documents: readonly unknown[],
): ReadonlyMap<string, readonly ToolingTaskShape[]> => {
  const tasks = new Map<string, ToolingTaskShape[]>();
  for (const document of documents)
    for (const node of configNodesOf(document))
      for (const [name, task] of Object.entries(recordOf(node.tooling))) {
        const declared = unwrap(task);
        if (!isPlainRecord(declared)) continue;
        const existing = tasks.get(name) ?? [];
        existing.push(declared as ToolingTaskShape);
        tasks.set(name, existing);
      }
  return tasks;
};

/** Script-backed tasks under the app root, declared by their front matter. */
const scriptTooling = Effect.fnUntraced(function* (
  appRoot: string,
): Effect.fn.Return<ReadonlyMap<string, readonly ToolingTaskShape[]>> {
  const inspection = yield* inspectBunShellScripts({ appRoot });
  if (inspection.problems.some((problem) => problem.io === true))
    yield* Effect.logWarning(
      "Could not read every .lando/scripts script, so a sensitive value an event step gives a script task may print unmasked.",
    );
  const tasks = new Map<string, ToolingTaskShape[]>();
  for (const script of inspection.scripts) {
    const { service, flags, args, disabled, destructive, env } = script.frontMatter;
    const name = script.id.startsWith("app:") ? script.id.slice("app:".length) : script.name;
    tasks.set(name, [
      {
        ...(service === undefined ? {} : { service }),
        ...(flags === undefined ? {} : { flags }),
        ...(args === undefined ? {} : { args }),
        ...(disabled === undefined ? {} : { disabled }),
        ...(destructive === undefined ? {} : { destructive }),
        ...(env === undefined ? {} : { env }),
      } as ToolingTaskShape,
    ]);
  }
  return tasks;
});

const mergeTooling = (
  ...maps: ReadonlyArray<ReadonlyMap<string, readonly ToolingTaskShape[]>>
): ReadonlyMap<string, readonly ToolingTaskShape[]> => {
  const merged = new Map<string, ToolingTaskShape[]>();
  for (const map of maps)
    for (const [name, tasks] of map) merged.set(name, [...(merged.get(name) ?? []), ...tasks]);
  return merged;
};

/** Sensitive var overrides a `task:` step gives, judged by the task's own `vars:` declarations. */
const taskVarTokens = (step: CommandStepInput, task: ToolingTaskShape): string[] => {
  const definitions = Object.fromEntries(
    Object.entries(recordOf(task.vars)).map(([name, variable]) => {
      const declared = unwrap(variable);
      return [name, { sensitive: isPlainRecord(declared) && declared.sensitive === true }];
    }),
  );
  return [...collectSensitiveInputTokens(step.vars, definitions)];
};

const toolingTokens = (
  step: CommandStepInput,
  tasks: ReadonlyMap<string, readonly ToolingTaskShape[]>,
): string[] => {
  const name = step.command.slice("app:".length);
  const tokens: string[] = [];
  for (const task of tasks.get(name) ?? []) {
    // A malformed authored task declares nothing readable; masking must not fail the operation.
    const normalized = (() => {
      try {
        return Result.getOrUndefined(normalizeToolingTask(name, task));
      } catch {
        return undefined;
      }
    })();
    if (normalized !== undefined)
      tokens.push(
        ...toolingInputRedactionTokens([normalized.input], {
          _tag: "NamedMaps",
          flags: step.flags,
          args: step.args,
          passthroughArgv: [],
        }),
        ...toolingInputRedactionTokens([normalized.input], {
          _tag: "RawArgv",
          // Authored YAML can write a numeric PIN without quotes; it prints as its decimal
          // text. Every other non-string (a boolean, null, a mapping) still occupies its
          // argv slot: dropping it would bind the next flag as the previous flag's value
          // and shift positionals, leaving a later sensitive value unmasked. The empty
          // placeholder holds the slot and is filtered out of the collected tokens, so a
          // boolean or null is never itself collected as a secret value.
          argv: step.raw.map((token) =>
            typeof token === "string"
              ? token
              : typeof token === "number" && Number.isFinite(token)
                ? String(token)
                : "",
          ),
        }),
      );
    if (step.task) tokens.push(...taskVarTokens(step, task));
  }
  return tokens;
};

/**
 * Secret-named flags in `raw` argv mask by name alone. A sensitive flag whose name says nothing
 * needs the target's declaration, and raw argv is not declaration-masked before the step runs.
 */
const rawSecretNamedTokens = (raw: readonly unknown[]): string[] => {
  const tokens: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const token = raw[index];
    if (typeof token !== "string") continue;
    if (token === "--") break;
    if (!token.startsWith("--") || token.length <= 2) continue;
    const equals = token.indexOf("=");
    const name = token.slice(2, equals < 0 ? undefined : equals);
    if (!(isSecretStructuralName(name) && isSecretInputName(name))) continue;
    const value = equals < 0 ? raw[index + 1] : token.slice(equals + 1);
    // Without a declaration the flag may be a switch: a following flag-like entry is not its
    // value, so it stays in play as a flag of its own instead of being skipped over.
    if (typeof value === "string" && value.length > 0 && !(equals < 0 && value.startsWith("-"))) {
      tokens.push(value);
      if (equals < 0) index++;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      // Authored YAML can write a numeric PIN without quotes; it prints as its decimal text.
      tokens.push(String(value));
      index++;
    }
  }
  return tokens;
};

/**
 * Sensitive values in `steps`, judged by recorded command declarations, by `tooling` task
 * declarations for `app:<task>` and `task:` steps, and by secret-named inputs either way.
 * Templated values are expression text, not the secret the expression resolves to at run time,
 * so they are left for the executor's registration. Values too short or plain to register as
 * exact matches (a four-digit PIN) are dropped here so they never suppress whole details on a
 * config or plan surface; the executor still registers what the step actually receives.
 */
export const collectSensitiveEventCommandTokens = Effect.fnUntraced(function* (input: {
  readonly steps: Iterable<unknown>;
  readonly tooling?: ReadonlyMap<string, readonly ToolingTaskShape[]>;
  readonly appRoot?: string;
  readonly coldEnv?: Readonly<Record<string, string | undefined>>;
  readonly coldCwd?: string;
}): Effect.fn.Return<readonly string[]> {
  const steps = [...input.steps].flatMap((step) => {
    const command = commandStepOf(step);
    return command === undefined ? [] : [command];
  });
  if (steps.length === 0) return [];
  const needsTooling = steps.some((step) => step.task || step.command.startsWith("app:"));
  const tooling = !needsTooling
    ? new Map<string, readonly ToolingTaskShape[]>()
    : mergeTooling(
        input.tooling ?? new Map(),
        input.appRoot === undefined ? new Map() : yield* scriptTooling(input.appRoot),
      );
  const recordedSteps = steps.filter((step) => !step.task);
  // A host without composition installed records nothing; masking must not fail the operation,
  // but the failure stays visible instead of silently printing sensitive values.
  const specs =
    recordedSteps.length === 0
      ? new Map()
      : yield* readEventCommandInputs(
          recordedSteps.map((step) => ({ lando: step.command }) as EventStep),
          input.coldEnv === undefined
            ? undefined
            : { env: input.coldEnv, ...(input.coldCwd === undefined ? {} : { cwd: input.coldCwd }) },
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(
                  "Could not read recorded command declarations, so a sensitive value an event step gives a command may print unmasked.",
                ).pipe(Effect.as(new Map<string, never>())),
          ),
        );
  const tokens = new Set<string>();
  for (const step of steps) {
    const found = [
      // Recorded declarations judge built-in and plugin `app:*` commands too; the tooling
      // declarations below judge the app's own tasks. Union both, fail-safe.
      ...(step.task
        ? []
        : [
            ...collectSensitiveInputTokens(step.flags, specs.get(step.command)?.flags),
            ...collectSensitiveInputTokens(step.args, specs.get(step.command)?.args),
            ...rawSecretNamedTokens(step.raw),
          ]),
      ...(needsTooling && (step.task || step.command.startsWith("app:")) ? toolingTokens(step, tooling) : []),
      // Secret-named vars mask by name even when no task declaration was found.
      ...(step.task ? collectSensitiveInputTokens(step.vars) : []),
    ];
    for (const token of found)
      if (!isTemplated(token) && isUsableExactRedactionValue(token)) tokens.add(token);
  }
  return [...tokens];
});

export interface EventCommandRedactionOptions {
  readonly appRoot?: string;
  readonly coldEnv?: Readonly<Record<string, string | undefined>>;
  readonly coldCwd?: string;
}

/** Sensitive event-step values anywhere in these Landofile documents. */
export const sensitiveEventCommandTokensForDocuments = Effect.fnUntraced(function* (
  documents: Iterable<unknown>,
  options: EventCommandRedactionOptions = {},
): Effect.fn.Return<readonly string[]> {
  const all = [...documents];
  return yield* collectSensitiveEventCommandTokens({
    steps: all.flatMap(stepsOfDocument),
    tooling: toolingOfDocuments(all),
    ...options,
  });
});

/** Sensitive event-step values in a plan's compiled events and tooling tasks. */
const collectForPlan = Effect.fnUntraced(function* (plan: AppPlanBase): Effect.fn.Return<readonly string[]> {
  const events =
    "events" in plan ? (plan.events as Readonly<Record<string, readonly EventStepPlan[]>>) : undefined;
  const steps: unknown[] = Object.values(events ?? {}).flatMap((entries) => entries.map(({ step }) => step));
  const parsed = steps.flatMap((step) => {
    const command = commandStepOf(step);
    return command === undefined ? [] : [command];
  });
  if (parsed.length === 0) return [];
  const needsTooling = parsed.some((step) => step.task || step.command.startsWith("app:"));
  return yield* collectSensitiveEventCommandTokens({
    steps,
    ...(needsTooling
      ? {
          tooling: new Map(
            Object.entries(effectiveToolingForPlan(plan) ?? {}).map(([name, task]) => [name, [task]]),
          ),
          appRoot: plan.root,
        }
      : {}),
  });
});

// One collection per plan events object, which survives plan spreads: publish, run, and
// per-step registration of the same plan share it instead of re-reading recorded declarations
// and scripts for every step. Root and extensions must also match, since tooling declarations
// and script discovery read them.
const planTokens = new WeakMap<
  object,
  { readonly root: string; readonly extensions: unknown; readonly tokens: Promise<readonly string[]> }
>();

export const sensitiveEventCommandTokensForPlan = Effect.fnUntraced(function* (
  plan: AppPlanBase,
): Effect.fn.Return<readonly string[]> {
  const events = "events" in plan ? (plan.events as object | undefined) : undefined;
  if (events === undefined) return yield* collectForPlan(plan);
  const cached = planTokens.get(events);
  if (cached !== undefined && cached.root === plan.root && cached.extensions === plan.extensions)
    return yield* Effect.promise(() => cached.tokens);
  const context = yield* Effect.context<never>();
  const tokens = Effect.runPromiseWith(context)(collectForPlan(plan));
  planTokens.set(events, { root: plan.root, extensions: plan.extensions, tokens });
  return yield* Effect.promise(() => tokens);
});
