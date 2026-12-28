import { homedir } from "node:os";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import type { McpRunInput } from "@lando/mcp/dispatch";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { CommandInputValidationError, InteractionRequiredError, McpToolInputError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import {
  CreateResult,
  PromptAnswer,
  TemplateDescription,
  TemplatePlanResult,
  TemplateTarget,
} from "@lando/sdk/schema";
import { InteractionService, Renderer, RuntimeCwd } from "@lando/sdk/services";
import { uiDocument, uiTable } from "@lando/sdk/ui";
import { Effect, Predicate, Result, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { TEMPLATE_MCP_META, builtInMeta } from "../built-in-command-meta";
import { renderCreateResult, renderTemplateDescription, templateUse } from "../commands/create";
import { countFooter } from "../commands/panel-counts";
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
} from "../templates/pipeline";
import { isPlanDigest } from "../templates/plan-digest";
import {
  type TemplateCommandId,
  bindTemplateTokens,
  inlineTemplateAnswers,
  projectName,
  templateAnswersFile,
} from "../templates/questions";
import { loadReviewedIndex, reviewedTemplates } from "../templates/reviewed-index";
import { uiDocumentResult } from "../ui-render";

const warnIndexUnavailable = (error: Effect.Error<ReturnType<typeof loadReviewedIndex>>, showing: string) =>
  publishCommandWarnings([
    {
      code: "LANDO_TEMPLATE_INDEX_UNAVAILABLE",
      message: `${error.message} Showing ${showing}.`,
      remediation: error.remediation,
      context: {
        kind: error.kind,
        ...("reason" in error && error.reason !== undefined ? { reason: error.reason } : {}),
      },
      ...("issues" in error ? { issues: error.issues } : {}),
    },
  ]);

/**
 * Bundled templates, then reviewed ones. Every `id` works in `lando create`. `leaveOut` drops the bundled
 * templates that can only be used the other way.
 */
const templateCatalog = Effect.fnUntraced(function* (
  indexUrl: string | undefined,
  leaveOut?: Exclude<TemplateTarget, "either">,
) {
  const { listBundledTemplates } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
  // A user who names an index asked for that index, so its failure is the command's failure.
  const requested = indexUrl !== undefined;
  const reviewed = yield* loadReviewedIndex(indexUrl, (cached) => !requested || cached !== undefined).pipe(
    // Being offline passes; a certificate or proxy sign-in problem lasts until the user fixes it.
    Effect.tap(({ staleBecause }) =>
      staleBecause?.reason === "trust"
        ? warnIndexUnavailable(staleBecause, "the last downloaded copy")
        : Effect.void,
    ),
    Effect.map(({ index }) => reviewedTemplates(index)),
    Effect.catch((error) =>
      requested
        ? Effect.fail(error)
        : warnIndexUnavailable(error, "bundled templates only").pipe(Effect.as([])),
    ),
  );
  const bundled = listBundledTemplates().filter(({ target }) => target !== leaveOut);
  return [...bundled, ...reviewed.map(({ name, summary }) => ({ id: `index:${name}`, title: summary }))];
});

const List = Schema.Struct({
  templates: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      target: Schema.optionalKey(TemplateTarget),
    }),
  ),
});
type ListedTemplate = (typeof List.Type)["templates"][number];

/** The reviewed index doesn't record a target; `lando templates:describe` reads it from the template. */
const listedUse = ({ target }: ListedTemplate) => (target === undefined ? "-" : templateUse(target));

export const listSpec: LandoCommandSpec<typeof List.Type> = {
  ...builtInMeta("meta:templates:list"),
  resultSchema: List,
  run: (input) =>
    templateCatalog(stringFlag(specFlagsOf(input), "index-url")).pipe(
      Effect.map((templates) => ({ templates })),
      Effect.scoped,
    ),
  render: ({ templates }) =>
    uiDocumentResult(
      uiDocument({
        title: "Templates",
        blocks: [
          uiTable(
            ["ID", "TITLE", "USE"],
            templates.map((template) => [
              escapeDiagnosticText(template.id),
              escapeDiagnosticText(template.title),
              listedUse(template),
            ]),
            { empty: "No templates available." },
          ),
        ],
        ...countFooter(templates.length, "template"),
      }),
      () =>
        templates
          .map((template) =>
            escapeDiagnosticText(`${template.id}  ${template.title}  ${listedUse(template)}`),
          )
          .join("\n"),
    ),
};

/** Validate `--approve` before acquisition, including every flag it conflicts with. */
const validateApprove = Effect.fnUntraced(function* (flags: Readonly<Record<string, unknown>>) {
  const value = stringFlag(flags, "approve");
  if (value === undefined) return;
  if (flags.trust === true || flags.describe === true || flags["dry-run"] === true)
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "approve",
      reason: "conflict",
      message: "--approve cannot be combined with --trust, --describe, or --dry-run.",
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

const pickTemplate = Effect.fnUntraced(function* (indexUrl: string | undefined, addMode: boolean) {
  const interaction = yield* InteractionService;
  if (!(yield* interaction.isInteractive)) return yield* missingTemplate();
  const templates = yield* templateCatalog(indexUrl, addMode ? "new" : "existing");
  return yield* interaction.select({
    name: "template",
    message: "Pick a template",
    choices: templates.map(({ id, title }) => ({
      value: id,
      label: escapeDiagnosticText(id.startsWith("index:") ? `${id} (${title})` : `${title} (${id})`),
    })),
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
  const addMode = flags.add === true;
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
  const ref = options.ref ?? (yield* pickTemplate(indexUrl, addMode));
  const located = yield* locate({
    operation,
    commandId,
    caller,
    ref,
    indexUrl,
  });
  const { cwd } = yield* CliInvocation;
  const describing = operation === "describe" || flags.describe === true;
  const fromFile = describing ? {} : yield* templateAnswersFile(flags, cwd, commandId);
  const acquired = yield* acquire(located, {
    cwd,
    home: homedir(),
    describing,
    humanOutput: !isMachineResultFormat(commandResultFormat(input)),
  });
  const { destination, named } = yield* bindTemplateTokens(acquired.questions.known, tokens, commandId);
  const dryRun = operation === "validate" || flags["dry-run"] === true;
  const approve = stringFlag(flags, "approve");
  const planInput: TemplatePlanInput = {
    mode: addMode ? "add" : "new",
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

const renderCreateCommand = (result: CreateResult, cwd?: string) =>
  result.status === "described" ? renderTemplateDescription(result) : renderCreateResult(result, cwd);

export const createSpec: LandoCommandSpec<CreateResult> = {
  ...builtInMeta("apps:create"),
  resultSchema: CreateResult,
  run: Effect.fn("CreateCommand.run")(function* (input: unknown) {
    const flags = specFlagsOf(input);
    yield* validateApprove(flags);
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
  // The start hint spells a new project's path from the folder the user ran the command in.
  prepareExecution: ({ context }) =>
    Result.succeed({ render: (result) => renderCreateCommand(result, context.cwd) }),
  render: (result) => renderCreateCommand(result),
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
  render: (result) => renderCreateResult(result),
};

const mcpArg = (
  args: Readonly<Record<string, unknown>>,
  key: "template" | "destination",
  toolId: TemplateCommandId,
): Effect.Effect<string, McpToolInputError> => {
  const value = args[key];
  return typeof value === "string" && value.length > 0
    ? Effect.succeed(value)
    : Effect.fail(
        new McpToolInputError({
          toolId,
          path: `args.${key}`,
          message: `Missing required argument "${key}" for tool ${toolId}.`,
          remediation: `Provide args.${key} as a non-empty string.`,
        }),
      );
};

const mcpAnswers = (
  flags: Readonly<Record<string, unknown>>,
  toolId: TemplateCommandId,
): Effect.Effect<Readonly<Record<string, PromptAnswer>>, McpToolInputError> => {
  const raw = flags.answers;
  if (raw === undefined) return Effect.succeed({});
  if (!Predicate.isObject(raw))
    return Effect.fail(
      new McpToolInputError({
        toolId,
        path: "flags.answers",
        message: `Template answers for tool ${toolId} must be an object.`,
        remediation: "Provide flags.answers as an object of typed answers by question address.",
      }),
    );
  const entries: [string, PromptAnswer][] = [];
  for (const [address, value] of Object.entries(raw)) {
    if (!Schema.is(PromptAnswer)(value) || (typeof value === "number" && !Number.isFinite(value)))
      return Effect.fail(
        new McpToolInputError({
          toolId,
          path: `flags.answers.${address}`,
          message: `Invalid answer for flags.answers.${address} on tool ${toolId}.`,
          remediation: "Provide a string, finite number, boolean, or array of those as the answer value.",
        }),
      );
    entries.push([address, value]);
  }
  return Effect.succeed(Object.fromEntries(entries));
};

const prepareMcpTemplate = Effect.fnUntraced(function* (
  input: McpRunInput,
  operation: TemplateOperation,
  commandId: TemplateCommandId,
) {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  const ref = yield* mcpArg(args, "template", commandId);
  const destination = operation === "describe" ? undefined : yield* mcpArg(args, "destination", commandId);
  const name = yield* projectName(flags);
  const answers = yield* mcpAnswers(flags, commandId);
  const callCwd = yield* RuntimeCwd;
  const located = yield* locate({
    operation,
    commandId,
    caller: "mcp",
    ref,
    indexUrl: undefined,
    sessionCwd: input.sessionCwd,
  });
  const acquired = yield* acquire(located, {
    cwd: callCwd,
    home: homedir(),
    describing: operation === "describe",
  });
  return { acquired, destination, name, answers };
});

const runMcpDescribe = Effect.fnUntraced(function* (input: McpRunInput) {
  const { acquired } = yield* prepareMcpTemplate(input, "describe", "meta:templates:describe");
  return describe(acquired);
});

const runMcpPlan = Effect.fnUntraced(function* (input: McpRunInput, operation: "create" | "validate") {
  const dryRun = operation === "validate";
  const flags = dryRun ? undefined : specFlagsOf(input);
  if (flags !== undefined) yield* validateApprove(flags);
  const commandId = dryRun ? "meta:templates:validate" : "apps:create";
  const { acquired, destination, name, answers } = yield* prepareMcpTemplate(input, operation, commandId);
  const approve = flags === undefined ? undefined : stringFlag(flags, "approve");
  const run = yield* plan(acquired, {
    mode: "new",
    destination,
    name,
    picked: false,
    answers,
    interaction: { noPrompt: true, mode: "non-interactive", yes: false },
    approval: { yes: false, trust: false, ...(approve === undefined ? {} : { approve }) },
    dryRun,
  });
  return dryRun ? run.planned : yield* run.apply;
});

export const templateMcpSpecs: ReadonlyArray<McpCommandSpec> = [
  {
    id: "meta:templates:describe",
    summary: builtInMeta("meta:templates:describe").summary,
    args: { template: TEMPLATE_MCP_META[0].args.template },
    run: runMcpDescribe,
    resultSchema: TemplateDescription,
  },
  {
    id: TEMPLATE_MCP_META[0].id,
    summary: TEMPLATE_MCP_META[0].summary,
    mcpAllowed: true,
    args: TEMPLATE_MCP_META[0].args,
    flags: TEMPLATE_MCP_META[0].flags,
    run: (input) => runMcpPlan(input, "validate"),
    resultSchema: TemplatePlanResult,
  },
  {
    id: "apps:create",
    summary: builtInMeta("apps:create").summary,
    args: TEMPLATE_MCP_META[0].args,
    flags: {
      ...TEMPLATE_MCP_META[0].flags,
      approve: {
        type: "string",
        description: "Exact approval.planDigest from meta:templates:validate that this apply must match.",
      },
    },
    run: (input) => runMcpPlan(input, "create"),
    resultSchema: CreateResult,
  },
];
