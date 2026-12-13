import { CommandInputValidationError, InteractionRequiredError } from "@lando/sdk/errors";
import { Effect, Predicate } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { CreateResult, createProject, renderCreateResult } from "../commands/create";
import { isMachineResultFormat } from "../format-flags";
import { parseAnswerFlags } from "../prompts/answer-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import {
  booleanFlag,
  commandResultFormat,
  specArgsOf,
  specFlagsOf,
  stringArrayFlag,
  stringFlag,
} from "../spec/input-coercion";

export const createSpec: LandoCommandSpec<typeof CreateResult.Type> = {
  ...builtInMeta("apps:create"),
  resultSchema: CreateResult,
  run: Effect.fn("CreateCommand.run")(function* (input: unknown) {
    const args = specArgsOf(input);
    const flags = specFlagsOf(input);
    const locator = stringFlag(args, "template");
    if (!locator)
      return yield* new InteractionRequiredError({
        promptName: "template",
        message: "Choose a Git template to create a project.",
        remediation: "Run `lando create <git-locator> [destination] --describe` to inspect a template.",
      });
    const describe = booleanFlag(flags, "describe");
    const dryRun = booleanFlag(flags, "dry-run");
    if (describe && dryRun)
      return yield* new CommandInputValidationError({
        target: "apps:create",
        kind: "flag",
        field: "dry-run",
        reason: "conflict",
        message: "Choose either --describe or --dry-run.",
        remediation: "Use --describe to see questions, then --dry-run to preview rendered files.",
      });
    const raw = stringArrayFlag(flags, "answer");
    const answers = parseAnswerFlags(raw);
    if (Object.keys(answers).length !== raw.length)
      return yield* new CommandInputValidationError({
        target: "apps:create",
        kind: "flag",
        field: "answer",
        reason: "invalid",
        message: "Invalid or duplicate template answer.",
        remediation: "Pass each answer once as --answer key=value.",
      });
    return yield* createProject({
      locator,
      destination: stringFlag(args, "destination"),
      describe,
      dryRun,
      answers,
      cli: Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli",
      yes: booleanFlag(flags, "yes"),
      trust: booleanFlag(flags, "trust"),
      nonInteractive:
        booleanFlag(flags, "no-interactive") || isMachineResultFormat(commandResultFormat(input)),
    });
  }),
  render: renderCreateResult,
};
