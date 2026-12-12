import { EventService, Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import { makeInteractionPrompter } from "../../interaction/prompter";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { recipeTsConsent } from "../../recipes/ts-consent";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { type InitAppOptions, type InitAppResult, initApp } from "../commands/init";
import { resolveInitDestination } from "../commands/init-destination";
import { makeInitWarning, renderInitCompletion } from "../commands/init-output";
import { initUsesMachineOutput, makeInitReview } from "../commands/init-review";
import { parseInitSourceFlags } from "../commands/init-source";
import { InitAppResultSchema } from "../commands/recipe-init-schemas";
import { mergeAnswerSources, parseAnswerFlags, resolveNonInteractive } from "../prompts/answer-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specArgsOf, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";

type InitCommandOptions = Omit<InitAppOptions, "privateFileAccess" | "recipeTsConsent"> & {
  readonly trust: boolean;
};

export interface InitFlags {
  readonly full: boolean;
  readonly "agent-skills"?: boolean;
  readonly name?: string;
  readonly recipe?: string;
  readonly source?: string;
  readonly url?: string;
  readonly id?: string;
  readonly "registry-url"?: string;
  readonly package?: string;
  readonly path?: string;
  readonly checksum?: string;
  readonly answer?: ReadonlyArray<string>;
  readonly option?: ReadonlyArray<string>;
  readonly answers?: string;
  readonly interactive?: boolean;
  readonly "no-interactive"?: boolean;
  readonly yes?: boolean;
  readonly trust?: boolean;
}

export const initOptionsFromInput = (input: unknown, context?: CliInvocationContext): InitCommandOptions => {
  const destination = stringFlag(specArgsOf(input), "destination");
  const values = specFlagsOf(input);
  const flags = {
    name: stringFlag(values, "name"),
    recipe: stringFlag(values, "recipe"),
    source: stringFlag(values, "source"),
    url: stringFlag(values, "url"),
    id: stringFlag(values, "id"),
    package: stringFlag(values, "package"),
    path: stringFlag(values, "path"),
    checksum: stringFlag(values, "checksum"),
    answers: stringFlag(values, "answers"),
    "registry-url": stringFlag(values, "registry-url"),
    answer: stringArrayFlag(values, "answer"),
    option: stringArrayFlag(values, "option"),
    full: booleanFlag(values, "full"),
    "agent-skills": booleanFlag(values, "agent-skills"),
    yes: booleanFlag(values, "yes"),
    trust: booleanFlag(values, "trust"),
    interactive: booleanFlag(values, "interactive"),
    "no-interactive": booleanFlag(values, "no-interactive"),
  };
  const answers = parseAnswerFlags(mergeAnswerSources(flags.answer, flags.option));
  const sourceOptions = parseInitSourceFlags({
    source: flags.source,
    url: flags.url,
    id: flags.id,
    package: flags.package,
    path: flags.path,
    checksum: flags.checksum,
  });
  const cwd = context?.cwd ?? process.cwd();
  return {
    cwd,
    full: flags.full === true,
    agentSkills: flags["agent-skills"] === true,
    answers,
    ...(flags.answers === undefined ? {} : { answersFile: flags.answers }),
    yes: flags.yes === true,
    trust: flags.trust === true,
    nonInteractive: resolveNonInteractive({
      interactive: flags.interactive === true,
      noInteractive: flags["no-interactive"] === true,
      isTTY: (context === undefined ? process.stdin.isTTY : context.io.stdinIsTTY) === true,
    }),
    ...sourceOptions,
    destination: resolveInitDestination({
      cwd,
      ...(typeof destination === "string" ? { destination } : {}),
      ...(flags.name === undefined ? {} : { name: flags.name }),
    }),
    ...(flags.name === undefined ? {} : { name: flags.name }),
    ...(flags.recipe === undefined ? {} : { recipe: flags.recipe }),
    ...(flags["registry-url"] === undefined ? {} : { registryUrl: flags["registry-url"] }),
  };
};

export const initSpec: LandoCommandSpec<typeof InitAppResultSchema.Type> = {
  ...builtInMeta("apps:init"),
  resultSchema: InitAppResultSchema,
  run: () => Effect.die("not implemented: apps:init"),
  prepareExecution: ({ input, context, selections, signal }) => {
    let reviewed = false;
    return Result.succeed({
      operation: Effect.gen(function* () {
        const events = yield* EventService;
        const privateFileAccess = yield* PrivateFileAccessService;
        const format = selections.resultFormat;
        const onWarn = yield* makeInitWarning();
        const { trust, ...options } = initOptionsFromInput(input, context);
        const renderer = yield* Renderer;
        const nonInteractive = options.nonInteractive === true || initUsesMachineOutput(format, renderer.id);
        const interaction = yield* makeInteractionPrompter(signal);
        const consent = yield* recipeTsConsent.forAuthority(trust ? "granted" : "ask", {
          yes: options.yes === true,
          nonInteractive,
        });
        const onPrepared = yield* makeInitReview({
          format,
          yes: options.yes === true,
          nonInteractive,
          ...(context.io.terminalColumns === undefined ? {} : { columns: context.io.terminalColumns }),
        });
        const { store: recipeSourceStore, registryClient } = yield* retainedRecipeSourceStore(
          options.registryUrl,
        );
        return yield* initApp({
          recipeSourceStore,
          registryClient,
          ...options,
          nonInteractive,
          interaction,
          ...(onPrepared === undefined
            ? {}
            : {
                onPrepared: async (review, reviewContext) => {
                  await onPrepared(review, reviewContext);
                  reviewed = true;
                },
              }),
          ...(signal === undefined ? {} : { signal }),
          onWarn,
          recipeTsConsent: consent,
          events,
          privateFileAccess,
        });
      }),
      render: (result) => renderInitCompletion(result as InitAppResult, reviewed),
    });
  },
};
