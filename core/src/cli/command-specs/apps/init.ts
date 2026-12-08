import { RecipeSourceError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { CliInvocationContext } from "../../../runtime/invocation-context";
import type { InitAppOptions } from "../../commands/init";
import { resolveInitDestination } from "../../commands/init-destination";
import { parseInitSourceFlags } from "../../commands/init-source";
import { InitAppResultSchema } from "../../commands/recipe-init-schemas";
import { recipeTrustFlag } from "../../commands/recipe-ts-authorization";
import { mergeAnswerSources, parseAnswerFlags, resolveNonInteractive } from "../../prompts/answer-flags";
import type { LandoCommandSpec } from "../../spec/command-base";
import { yesFlag } from "../../spec/confirmation-flag";
import { booleanFlag, specArgsOf, specFlagsOf, stringArrayFlag, stringFlag } from "../../spec/input-coercion";
import { Args, Flags } from "../../spec/metadata";

type InitCommandOptions = Omit<InitAppOptions, "privateFileAccess" | "recipeTsConsent"> & {
  readonly trust: boolean;
};

/**
 * `lando apps:init` — interactive scaffolding for new Lando apps.
 *
 * Native-only composition; not exported as a function from `@lando/core/cli`.
 */

export interface InitFlags {
  readonly full: boolean;
  readonly "agent-skills"?: boolean;
  readonly "git-credential-helper"?: boolean;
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
    "git-credential-helper": booleanFlag(values, "git-credential-helper"),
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
  let hostCredentialOrigin: string | undefined;
  if (flags["git-credential-helper"] === true) {
    const url = sourceOptions.source === "git" && sourceOptions.url ? URL.parse(sourceOptions.url) : null;
    if (url?.protocol !== "https:") {
      throw new RecipeSourceError({
        source: "git",
        kind: "unsupported-source",
        message: "--git-credential-helper requires an explicit HTTPS Git recipe source.",
        remediation:
          "Pass --source=git --url=https://<host>/<repo> with --git-credential-helper, or omit the flag.",
      });
    }
    hostCredentialOrigin = url.origin;
  }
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
    ...(hostCredentialOrigin === undefined ? {} : { hostCredentialOrigin }),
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
  resultSchema: InitAppResultSchema,
  id: "apps:init",
  onlineAcquisition: true,
  helpGroup: "common",
  summary: "Generate a new Lando app.",
  namespace: "apps",
  topLevelAlias: true,
  aliases: ["init"],
  bootstrap: "minimal",
  args: {
    destination: Args.string({ description: "Output directory.", required: false, ignoreStdin: true }),
  },
  flags: {
    name: Flags.string({ description: "App name (slugified for the project id)." }),
    source: Flags.string({ description: "Remote recipe source (git, tarball, npm, registry)." }),
    url: Flags.string({
      description:
        "Remote recipe source URL (for --source=git/tarball); git accepts @ref (tag, branch, or full commit SHA).",
    }),
    "git-credential-helper": Flags.boolean({
      description:
        "Let host Git use your credential helper for the HTTPS --source=git URL without asking; never for its extends: parents.",
      default: false,
    }),
    id: Flags.string({ description: "Recipe id for --source=registry." }),
    "registry-url": Flags.string({
      description:
        "Override the registry base URL for --source=registry or --source=npm, including npm recipe parents.",
    }),
    package: Flags.string({
      description: "npm package spec <name>[@version] (for --source=npm).",
    }),
    path: Flags.string({ description: "Subdirectory within a remote recipe source." }),
    checksum: Flags.string({
      description: "Expected SHA-256 of a --source=tarball archive (64 hex chars).",
    }),
    recipe: Flags.string({ description: "Recipe to apply." }),
    full: Flags.boolean({ description: "Use full recipe defaults instead of prompts." }),
    "agent-skills": Flags.boolean({
      description: "Install the Lando agent skill pack into the new app (off by default).",
      default: false,
    }),
    trust: recipeTrustFlag(),
    yes: yesFlag("Accept every prompt's default without asking."),
    "no-interactive": Flags.boolean({
      aliases: ["non-interactive"],
      description:
        "Disable interactive prompting. Missing required answers fail with RecipeMissingAnswerError.",
      default: false,
    }),
    answer: Flags.string({
      description: "Recipe answer in key=value form (repeatable).",
      multiple: true,
    }),
    option: Flags.string({
      description: "Recipe option in key=value form (repeatable).",
      multiple: true,
    }),
    answers: Flags.string({ description: "Path to a JSON answers file." }),
    interactive: Flags.boolean({
      description: "Force interactive prompting even when stdin or stderr is not a terminal.",
      default: false,
    }),
  },
  run: () => Effect.die("not implemented: apps:init"),
};
