import { IsolateMode } from "@lando/sdk/schema";
import { Effect } from "effect";
import { cliRecipeTsGrant, recipeTrustFlag } from "../../../commands/recipe-ts-authorization";
import {
  type ScratchStartResult,
  ScratchStartResultSchema,
  renderScratchStartResult,
  scratchStart,
  scratchStartOptionsFromInput,
} from "../../../commands/scratch";
import type { LandoCommandSpec } from "../../../spec/command-base";
import { yesFlag } from "../../../spec/confirmation-flag";
import { Flags } from "../../../spec/metadata";

export const appsScratchStartSpec: LandoCommandSpec<ScratchStartResult> = {
  resultSchema: ScratchStartResultSchema,
  id: "apps:scratch:start",
  summary: "Start a scratch Lando app.",
  namespace: "apps",
  topLevelAlias: ["scratch:start", "scratch"],
  aliases: ["scratch:start", "scratch"],
  bootstrap: "scratch",
  examples: ["lando scratch --fork --isolate=cwd", "lando scratch --fork --mount-cwd=/workspace"],
  flags: {
    fork: Flags.boolean({ description: "Fork an existing app.", default: false }),
    from: Flags.string({ description: "Recipe reference to materialize as a scratch app." }),
    source: Flags.string({
      helpValue: "path",
      description:
        "Directory to discover the app to fork from. Requires --fork; defaults to the current directory.",
    }),
    detach: Flags.boolean({ description: "Return after acquiring the scratch app.", default: false }),
    name: Flags.string({ description: "Base name for the generated scratch id." }),
    answer: Flags.string({ description: "Recipe answer in key=value form (repeatable).", multiple: true }),
    option: Flags.string({
      description: "Alias for --answer in key=value form (repeatable).",
      multiple: true,
    }),
    answers: Flags.string({ description: "Path to a JSON answers file." }),
    yes: yesFlag("Accept every recipe prompt's default without asking."),
    trust: recipeTrustFlag(),
    interactive: Flags.boolean({
      description: "Force interactive prompting even when stdin or stderr is not a terminal.",
      default: false,
    }),
    "no-interactive": Flags.boolean({
      aliases: ["non-interactive"],
      description: "Never prompt; recipe prompts must be satisfied by defaults or --answer.",
      default: false,
    }),
    isolate: Flags.string({
      options: IsolateMode.literals,
      description:
        "Scratch isolation mode. Defaults to full for forks and baked for recipes. Use cwd to share app-relative mounts from your working directory; writes can change host files.",
    }),
    "mount-cwd": Flags.string({
      helpValue: "container-path",
      attachedValue: {
        remediation: "Use --isolate=cwd to share app-relative mounts, or --mount-cwd=<path> to add one bind.",
      },
      description:
        "Add one writable bind of your working directory in the app's primary service, without changing isolation.",
    }),
    "share-global-storage": Flags.boolean({
      default: false,
      description: "Join the shared cross-app network and expose the global app's storage scope.",
    }),
    exclude: Flags.string({
      description:
        "Add a path pattern to the .lando/fork-ignore and built-in exclusions for a fully isolated fork (repeatable; up to 128 patterns, 512 UTF-8 bytes each).",
      allowEmpty: true,
      multiple: true,
    }),
    "keep-on-failure": Flags.boolean({
      default: false,
      description: "Keep the scratch root and registry entry when startup fails.",
    }),
    "no-local-overrides": Flags.boolean({
      default: false,
      description: "Ignore local and user Landofile layers when forking an app.",
    }),
    "no-hostname-suffix": Flags.boolean({
      default: false,
      description: "Keep every planned route hostname unchanged.",
    }),
    hostname: Flags.string({
      description: "Keep this exact planned route hostname unchanged (repeatable).",
      multiple: true,
    }),
  },
  run: (input) => {
    const options = scratchStartOptionsFromInput(input);
    return Effect.flatMap(cliRecipeTsGrant(input, options), (recipeTs) =>
      scratchStart(recipeTs === undefined ? options : { ...options, recipeTs }),
    );
  },
  render: (result) => renderScratchStartResult(result),
};
