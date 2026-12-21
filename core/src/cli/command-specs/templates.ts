import { homedir } from "node:os";
import { resolve } from "node:path";
import { withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { CommandInputValidationError, InteractionRequiredError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { CreateResult, TemplateDescription, TemplatePlanResult } from "@lando/sdk/schema";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { uiDocument, uiList, uiSection, uiTable } from "@lando/sdk/ui";
import { Effect, Predicate, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { renderCreateResult, renderTemplateDescription } from "../commands/create";
import { isMachineResultFormat } from "../format-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import { commandResultFormat, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";
import {
  type TemplateOperation,
  type TemplatePlanInput,
  acquire,
  describe,
  locate,
  plan,
  templateTargetError,
} from "../templates/pipeline";
import { isPlanDigest } from "../templates/plan-digest";
import {
  type TemplateCommandId,
  bindTemplateTokens,
  inlineTemplateAnswers,
  projectName,
  templateAnswersFile,
  templateUsageError,
} from "../templates/questions";
import { loadReviewedIndex } from "../templates/reviewed-index";
import { uiDocumentResult } from "../ui-render";

const CheckpointInspection = Schema.Struct({
  inspection: Schema.Literal("verified"),
  destination: Schema.String,
  phase: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["file", "directory"]),
      path: Schema.String,
      mode: Schema.Number,
    }),
  ),
  emptyDirectories: Schema.Array(Schema.String),
  exportScope: Schema.Union([
    Schema.Struct({ status: Schema.Literal("unrecorded") }),
    Schema.Struct({
      status: Schema.Literals(["inspection-only", "authorized"]),
      allowed: Schema.Number,
      excluded: Schema.Number,
      protected: Schema.Number,
    }),
  ]),
});
const ManagedCheckpointExport = Schema.Struct({
  export: Schema.Literal("published"),
  folder: Schema.String,
});
const CreateCommandResult = Schema.Union([CreateResult, CheckpointInspection, ManagedCheckpointExport]);
const templateCatalog = Effect.fnUntraced(function* (indexUrl: string | undefined) {
  const { listBundledTemplates } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
  const bundled = listBundledTemplates();
  const indexed = yield* loadReviewedIndex(indexUrl, { optionalDefault: true });
  const claimed = new Set(bundled.map(({ id }) => id));
  const templates = bundled.map(({ id, title }) => ({ id, title, locator: id }));
  const shadowed: typeof templates = [];
  for (const { kind, name, summary, locator } of indexed?.entries ?? []) {
    if (kind !== "template" || locator.kind !== "git") continue;
    const row = { id: name, title: summary, locator: `index:${name}` };
    if (claimed.has(name)) shadowed.push(row);
    else templates.push(row);
  }
  return { templates, shadowed };
});

const List = Schema.Struct({
  templates: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  shadowed: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const listSpec: LandoCommandSpec<typeof List.Type> = {
  ...builtInMeta("meta:templates:list"),
  resultSchema: List,
  run: (input) =>
    templateCatalog(stringFlag(specFlagsOf(input), "index-url")).pipe(
      Effect.map(({ templates, shadowed }) => ({
        templates: templates.map(({ id, title }) => ({ id, title })),
        ...(shadowed.length === 0 ? {} : { shadowed: shadowed.map(({ id }) => id) }),
      })),
      Effect.scoped,
    ),
  render: ({ templates, shadowed = [] }) =>
    uiDocumentResult(
      uiDocument({
        title: "Templates",
        blocks: [
          uiTable(
            ["ID", "TITLE"],
            templates.map(({ id, title }) => [escapeDiagnosticText(id), escapeDiagnosticText(title)]),
            { empty: "No templates available." },
          ),
        ],
        ...(shadowed.length === 0
          ? {}
          : {
              sections: [
                uiSection("shadowed", [
                  uiList(
                    shadowed.map((id) => ({
                      text: escapeDiagnosticText(
                        `index:${id} is shadowed by bundled template ${id}. Use index:${id} to select it.`,
                      ),
                      tone: "warn" as const,
                    })),
                  ),
                ]),
              ],
            }),
        footer: `${templates.length} ${templates.length === 1 ? "template" : "templates"}`,
      }),
      () =>
        [
          ...templates.map(({ id, title }) => `${id}  ${title}`),
          ...shadowed.map(
            (id) => `index:${id} is shadowed by bundled template ${id}. Use index:${id} to select it.`,
          ),
        ]
          .map(escapeDiagnosticText)
          .join("\n"),
    ),
};

const approvedPaths = (input: unknown) => (Schema.is(Schema.Array(Schema.String))(input) ? input : []);

const hasCheckpointFlag = (flags: Readonly<Record<string, unknown>>): boolean =>
  flags["checkpoint-for-export"] === true ||
  flags["capture-export-checkpoint"] === true ||
  flags["inspect-checkpoint"] === true ||
  flags["export-checkpoint"] !== undefined ||
  flags["approve-export-file"] !== undefined ||
  flags["approve-export-empty-directory"] !== undefined;

/** Validate `--approve` before acquisition, including every flag it conflicts with. */
const validateApprove = Effect.fnUntraced(function* (flags: Readonly<Record<string, unknown>>) {
  const value = stringFlag(flags, "approve");
  if (value === undefined) return;
  if (
    flags.trust === true ||
    flags.describe === true ||
    flags["dry-run"] === true ||
    hasCheckpointFlag(flags)
  )
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "approve",
      reason: "conflict",
      message: "--approve cannot be combined with --trust, --describe, --dry-run, or a checkpoint flag.",
      remediation: "Use --approve alone to apply a reviewed plan, or drop --approve to use this flag.",
    });
  if (!isPlanDigest(value))
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "approve",
      reason: "invalid",
      message: "Invalid plan digest.",
      remediation: "Rerun with --dry-run and pass the approval.planDigest value it reports to --approve.",
    });
});

const request = (input: unknown) => {
  const args = specArgsOf(input);
  const tokens =
    Predicate.isObject(input) && Schema.is(Schema.Array(Schema.String))(input.parsedArgv)
      ? input.parsedArgv.slice(1)
      : typeof args.destination === "string"
        ? [args.destination]
        : [];
  return {
    ref: stringFlag(args, "template"),
    tokens,
    flags: specFlagsOf(input),
  };
};

const missingTemplate = () =>
  new InteractionRequiredError({
    message: "Choose a template.",
    promptName: "template",
    remediation: "Run lando templates or pass a local directory such as ./starter.",
  });

const pickTemplate = Effect.fnUntraced(function* (indexUrl: string | undefined) {
  const interaction = yield* InteractionService;
  if (!(yield* interaction.isInteractive)) return yield* missingTemplate();
  const { templates, shadowed } = yield* templateCatalog(indexUrl);
  if (templates.length === 0) return yield* missingTemplate();
  return yield* interaction.select({
    name: "template",
    message: "Pick a template",
    choices: [
      ...templates.map(({ id, title, locator }) => ({
        value: locator,
        label: escapeDiagnosticText(`${title} (${id})`),
      })),
      // The qualified ID leads so a long summary cannot push the source off a narrow terminal.
      ...shadowed.map(({ title, locator }) => ({
        value: locator,
        label: escapeDiagnosticText(`${locator} (${title})`),
      })),
    ],
  });
});

const commandIds = {
  create: "apps:create",
  describe: "meta:templates:describe",
  validate: "meta:templates:validate",
} as const satisfies Record<TemplateOperation, TemplateCommandId>;

const prepareCommand = Effect.fnUntraced(function* (input: unknown, operation: TemplateOperation) {
  const options = request(input);
  const { flags, tokens } = options;
  const commandId = commandIds[operation];
  if (flags.add === true) return yield* templateTargetError();
  const inline = yield* inlineTemplateAnswers(flags, commandId);
  const name = yield* projectName(flags);
  const caller =
    Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli" ? "native-cli" : "embedded";
  const interaction = yield* InteractionService;
  const terminal = yield* interaction.isInteractive;
  // `--interactive` answers questions from piped input; the picker and approvals still need a terminal.
  const noPrompt =
    isMachineResultFormat(commandResultFormat(input)) ||
    flags["no-interactive"] === true ||
    flags.approve !== undefined ||
    (yield* Renderer).id === "json" ||
    (!terminal && flags.interactive !== true);
  const picking = options.ref === undefined;
  if (
    options.ref === "" ||
    (picking &&
      (operation !== "create" || caller !== "native-cli" || noPrompt || !terminal || flags.yes === true))
  )
    return yield* missingTemplate();
  const indexUrl = stringFlag(flags, "index-url");
  const ref = options.ref ?? (yield* pickTemplate(indexUrl));
  const located = yield* locate({
    operation,
    commandId,
    caller,
    ref,
    indexUrl,
    exportCheckpoint: flags["checkpoint-for-export"] === true,
  });
  const { cwd } = yield* CliInvocation;
  const describing = operation === "describe" || flags.describe === true;
  const fromFile = describing ? {} : yield* templateAnswersFile(flags, cwd, commandId);
  const acquired = yield* acquire(located, { cwd, home: homedir(), describing });
  const { destination, named } = yield* bindTemplateTokens(acquired.questions.known, tokens, commandId);
  const dryRun = operation === "validate" || flags["dry-run"] === true;
  const approve = stringFlag(flags, "approve");
  const exportCheckpoint =
    flags["checkpoint-for-export"] === true
      ? {
          files: approvedPaths(flags["approve-export-file"]),
          directories: approvedPaths(flags["approve-export-empty-directory"]),
        }
      : undefined;
  const planInput: TemplatePlanInput = {
    destination,
    name,
    picked: picking,
    answers: { ...fromFile, ...inline, ...named },
    interaction: {
      noPrompt,
      mode: noPrompt ? "non-interactive" : flags.interactive === true ? "interactive" : "auto",
      yes: flags.yes === true,
      ...(dryRun || noPrompt || caller !== "native-cli" ? {} : { editorCwd: cwd }),
    },
    approval: {
      yes: flags.yes === true,
      trust: flags.trust === true,
      ...(approve === undefined ? {} : { approve }),
    },
    dryRun,
    ...(exportCheckpoint === undefined ? {} : { exportCheckpoint }),
  };
  return { acquired, planInput };
});

const createTemplate = Effect.fnUntraced(function* (input: unknown) {
  const options = request(input);
  const { acquired, planInput } = yield* prepareCommand(input, "create");
  if (options.flags.describe === true) return describe(acquired);
  const run = yield* plan(acquired, planInput);
  return run.dryRun ? run.planned : yield* run.apply;
});

export const createSpec: LandoCommandSpec<typeof CreateCommandResult.Type> = {
  ...builtInMeta("apps:create"),
  resultSchema: CreateCommandResult,
  run: Effect.fn("CreateCommand.run")(function* (input: unknown) {
    const options = request(input);
    const { flags } = options;
    yield* validateApprove(flags);
    const capture = flags["capture-export-checkpoint"] === true;
    const inspect = flags["inspect-checkpoint"] === true;
    const approvals = approvedPaths(flags["approve-export-file"]);
    const directoryApprovals = approvedPaths(flags["approve-export-empty-directory"]);
    const withExportCheckpoint = flags["checkpoint-for-export"] === true;
    const exportFolder = stringFlag(flags, "export-checkpoint");
    if (withExportCheckpoint) {
      if (
        !Predicate.isObject(input) ||
        input.hostIo !== "cli" ||
        !options.ref ||
        capture ||
        inspect ||
        exportFolder !== undefined ||
        flags.describe ||
        flags["dry-run"] ||
        flags.add ||
        approvals.length + directoryApprovals.length === 0
      )
        return yield* templateUsageError(
          "apps:create",
          "Run a native local create with explicit checkpoint approval.",
        );
      return yield* createTemplate(input);
    }
    if (
      capture ||
      inspect ||
      exportFolder !== undefined ||
      approvals.length + directoryApprovals.length > 0
    ) {
      const field = capture
        ? "capture-export-checkpoint"
        : inspect
          ? "inspect-checkpoint"
          : exportFolder !== undefined
            ? "export-checkpoint"
            : "approve-export-file";
      if (
        Number(capture) + Number(inspect) + Number(exportFolder !== undefined) !== 1 ||
        ((capture || exportFolder !== undefined) && !(Predicate.isObject(input) && input.hostIo === "cli")) ||
        (capture && approvals.length === 0) ||
        directoryApprovals.length > 0 ||
        (!capture && approvals.length > 0) ||
        !options.ref ||
        options.tokens.length > 0 ||
        flags.name !== undefined ||
        flags["index-url"] !== undefined ||
        flags.interactive ||
        flags["no-interactive"] ||
        flags.describe ||
        flags["dry-run"] ||
        flags.add ||
        flags.trust ||
        flags.yes ||
        flags.answer !== undefined ||
        flags.answers !== undefined
      ) {
        return yield* new CommandInputValidationError({
          target: "apps:create",
          kind: "flag",
          field,
          reason: "conflict",
          message: "Choose one checkpoint operation and pass one destination.",
          remediation:
            "Use --inspect-checkpoint, --capture-export-checkpoint with --approve-export-file, or --export-checkpoint <folder-name>.",
        });
      }
      const { cwd } = yield* CliInvocation;
      return yield* withTemplateRunJournal(resolve(cwd, options.ref), (journal) =>
        Effect.gen(function* () {
          if (exportFolder !== undefined) return yield* journal.exportInitialCheckpoint(exportFolder);
          if (capture) yield* journal.captureApprovedCheckpoint(approvals);
          return yield* journal.inspectInitialCheckpoint();
        }),
      );
    }
    if (flags.describe === true && flags["dry-run"] === true)
      return yield* new CommandInputValidationError({
        target: "apps:create",
        kind: "flag",
        field: "dry-run",
        reason: "conflict",
        message: "Choose either --describe or --dry-run.",
        remediation: "Use --describe to see questions, then --dry-run to preview rendered files.",
      });
    return yield* createTemplate(input);
  }, Effect.scoped),
  render: (result) => {
    if ("export" in result) return `Checkpoint exported to ${escapeDiagnosticText(result.folder)}.`;
    if ("inspection" in result) {
      const heading = `Verified initial checkpoint for ${escapeDiagnosticText(result.destination)} (run phase ${result.phase})`;
      const lines = result.entries.map(
        ({ kind, path, mode }) => `  ${mode.toString(8).padStart(4, "0")}  ${kind}  ${path}`,
      );
      const coverage =
        result.exportScope.status === "unrecorded"
          ? "Export authorization was not recorded for this checkpoint."
          : `Export authorization covers ${result.exportScope.allowed} entries. Capture excluded ${result.exportScope.excluded} and withheld ${result.exportScope.protected} from export.`;
      return [heading, ...lines, coverage, "No files were restored or exported."].join("\n");
    }
    return result.status === "described" ? renderTemplateDescription(result) : renderCreateResult(result);
  },
};
export const describeSpec: LandoCommandSpec<TemplateDescription> = {
  ...builtInMeta("meta:templates:describe"),
  resultSchema: TemplateDescription,
  run: (input) =>
    prepareCommand(input, "describe").pipe(
      Effect.map(({ acquired }) => describe(acquired)),
      Effect.scoped,
    ),
  render: renderTemplateDescription,
};
export const validateSpec: LandoCommandSpec<TemplatePlanResult> = {
  ...builtInMeta("meta:templates:validate"),
  resultSchema: TemplatePlanResult,
  run: (input) =>
    prepareCommand(input, "validate").pipe(
      Effect.flatMap(({ acquired, planInput }) => plan(acquired, planInput)),
      Effect.map(({ planned }) => planned),
      Effect.scoped,
    ),
  render: renderCreateResult,
};
