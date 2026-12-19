import { basename, resolve } from "node:path";
import { assertNoTemplateRun } from "@lando/engine/template-run/journal";
import {
  type TemplateConsentScope,
  TemplateConsentVia,
  decideTemplateConsent,
  templateRunnableDigest,
} from "@lando/engine/templates/consent-policy";
import {
  grantTemplateConsent,
  listTemplateConsents,
  templateConsentMatches,
} from "@lando/engine/templates/consent-receipts";
import { parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { uiCallout, uiDiff, uiDocument, uiKv, uiRows, uiSection } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { CliInvocation } from "../../runtime/invocation-context";
import { confirmThroughInteraction } from "../require-confirmation";
import { TemplateSourceError, TemplateTargetError, checkOutput, publish } from "../templates/files";
import { inspectDestination, verifyGitDestination } from "../templates/git-destination";
import {
  GitTemplateQuestion,
  acquireTemplate,
  inspectTemplate,
  prepareTemplateFiles,
} from "../templates/git-source";
import {
  bindTemplateTokens,
  describeQuestions,
  projectName,
  readTemplateAnswers,
} from "../templates/questions";
import { loadReviewedIndex } from "../templates/reviewed-index";
import { type RenderContext, renderUiResult } from "../ui-render";

const DescribedGitQuestion = GitTemplateQuestion.mapFields((fields) => ({
  ...fields,
  address: fields.name,
}));
const summary = {
  template: Schema.Struct({
    id: Schema.String,
    version: Schema.String,
    title: Schema.String,
    description: Schema.String,
  }),
  source: Schema.Struct({
    kind: Schema.Literals(["git", "index"]),
    url: Schema.String,
    commit: Schema.String,
    subdir: Schema.optionalKey(Schema.String),
  }),
  mode: Schema.Literal("new"),
  destination: Schema.String,
  questions: Schema.Array(DescribedGitQuestion),
};
const file = { path: Schema.String, rendered: Schema.Boolean };
const plan = {
  ...summary,
  files: Schema.Array(Schema.Struct({ ...file, digest: Schema.String, byteLength: Schema.Number })),
};
export const GitCreateResult = Schema.Union([
  Schema.Struct({
    ...summary,
    status: Schema.Literal("described"),
    files: Schema.Array(Schema.Struct(file)),
  }),
  Schema.Struct({ ...plan, status: Schema.Literal("planned") }),
  Schema.Struct({ ...plan, status: Schema.Literal("created"), consent: TemplateConsentVia }),
]);

interface GitCreateInput {
  readonly locator: string;
  readonly tokens: readonly string[];
  readonly flags: Readonly<Record<string, unknown>>;
  readonly cli: boolean;
  readonly picking: boolean;
  readonly indexUrl: string | undefined;
  readonly readOnly?: true;
  readonly machine: boolean;
}

interface ConsentOptions {
  readonly yes: boolean;
  readonly trust: boolean;
  readonly nonInteractive: boolean;
}

class TemplateConsentRequiredError extends Schema.TaggedError<TemplateConsentRequiredError>()(
  "TemplateConsentRequiredError",
  {
    message: Schema.String,
    reason: Schema.String,
    trustReasons: Schema.Array(Schema.String),
    remediation: Schema.NonEmptyString,
  },
) {}

const PROMPT_FILE_LIMIT = 10;

interface ConsentPromptContext {
  readonly template: { readonly id: string; readonly version: string; readonly title: string };
  readonly files: readonly { readonly path: string; readonly rendered: boolean }[];
  readonly previewCommand: string;
}

const quoteShellArg = (value: string): string => {
  const safe = escapeDiagnosticText(value);
  return /^[A-Za-z0-9_./:@#=-]+$/u.test(safe) ? safe : `'${safe.replaceAll("'", "'\\''")}'`;
};

const formatConsentPrompt = (
  scope: TemplateConsentScope,
  trustReasons: readonly string[],
  context: ConsentPromptContext,
): string => {
  const shown = context.files.slice(0, PROMPT_FILE_LIMIT);
  const remaining = context.files.length - shown.length;
  const countLabel = `${context.files.length} ${context.files.length === 1 ? "file" : "files"}`;
  const source =
    scope.source.revision === undefined
      ? scope.source.locator
      : `${scope.source.locator} at ${scope.source.revision}`;
  return [
    `Template: ${escapeDiagnosticText(context.template.title)} (${escapeDiagnosticText(context.template.id)}@${escapeDiagnosticText(context.template.version)})`,
    `Source:   ${escapeDiagnosticText(source)}`,
    `Target:   ${escapeDiagnosticText(scope.target.canonicalDestination)}`,
    `Files (${context.files.length}):`,
    ...shown.map((entry) => `  - ${escapeDiagnosticText(entry.path)}${entry.rendered ? " (rendered)" : ""}`),
    ...(remaining > 0 ? [`  ... and ${remaining} more ${remaining === 1 ? "file" : "files"}`] : []),
    ...(trustReasons.length > 0 ? [`Trust reasons: ${trustReasons.join(", ")}`] : []),
    `Create ${countLabel} and save approval for future runs with this exact source revision, destination, and file plan?`,
  ].join("\n");
};

const consentRemediation = (
  reason: string,
  trustReasons: readonly string[],
  previewCommand?: string,
): string => {
  if (reason === "caller-not-authorized") return "Run `lando create` from the native CLI.";
  const preview = previewCommand ?? "lando create <template> [destination] --dry-run";
  if (reason === "trust-required" || trustReasons.length > 0)
    return `Review with \`${preview}\`, then run the CLI with --trust to approve.`;
  return `Review with \`${preview}\`, then run the CLI with --yes (one-time) or --trust (save approval).`;
};

const consentRequired = (reason: string, trustReasons: readonly string[] = [], previewCommand?: string) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The template was not approved. No project files were written.",
    remediation: consentRemediation(reason, trustReasons, previewCommand),
  });

const authorize = Effect.fnUntraced(function* (
  scope: TemplateConsentScope,
  options: ConsentOptions,
  context: ConsentPromptContext,
) {
  if (options.yes && !options.trust) {
    const decision = decideTemplateConsent(scope, { request: { kind: "yes" } });
    if (decision.kind === "allow") return decision.via;
  }

  const interaction = yield* InteractionService;
  const receipts = yield* listTemplateConsents();
  let request: { readonly kind: "yes" | "trust" } | undefined;
  if (options.trust) request = { kind: "trust" };
  else if (options.yes) request = { kind: "yes" };
  const decision = decideTemplateConsent(scope, {
    hasFilesOnlyReceipt: (binding) => receipts.some((receipt) => templateConsentMatches(receipt, binding)),
    canPrompt: !options.nonInteractive && (yield* interaction.isInteractive),
    ...(request === undefined ? {} : { request }),
  });
  switch (decision.kind) {
    case "allow":
      if ("grant" in decision) yield* grantTemplateConsent(decision.grant);
      return decision.via;
    case "deny":
      return yield* consentRequired(decision.reason, decision.trustReasons, context.previewCommand);
    case "prompt": {
      const response = yield* confirmThroughInteraction(
        interaction,
        formatConsentPrompt(scope, decision.trustReasons, context),
      );
      const review = decideTemplateConsent(scope, {
        request: { kind: "review", binding: decision.binding, accepted: response === "accepted" },
      });
      if (review.kind !== "allow")
        return yield* consentRequired(response, review.trustReasons, context.previewCommand);
      if ("grant" in review) yield* grantTemplateConsent(review.grant);
      return review.via;
    }
  }
});

const resolveGitDestination = Effect.fnUntraced(function* (
  cwd: string,
  supplied: string | undefined,
  id: string,
  picking: boolean,
) {
  if (!picking || supplied !== undefined) return yield* inspectDestination(resolve(cwd, supplied ?? id));
  const interaction = yield* InteractionService;
  let message = "Where should Lando create the project? Enter a new or empty folder.";
  while (true) {
    const answer = yield* interaction.prompt({
      name: "destination",
      type: "text",
      message,
      validate: { pattern: "\\S", message: "Enter a destination directory." },
    });
    if (typeof answer !== "string" || !answer.trim())
      return yield* new TemplateTargetError({
        message: "A destination is required.",
        remediation: "Enter a path to a missing or empty directory.",
      });
    const target = yield* Effect.result(inspectDestination(resolve(cwd, answer)));
    if (target._tag === "Success") return target.success;
    message = "Choose a missing or empty folder without symlinks.";
  }
});

export const createGitProject = Effect.fn("Template.createGit")(function* (input: GitCreateInput) {
  if (!input.cli && !input.readOnly) return yield* consentRequired("caller-not-authorized");
  const { flags } = input;
  const describe = flags.describe === true;
  const dryRun = input.readOnly === true || flags["dry-run"] === true;
  const { cwd } = yield* CliInvocation;
  const answerSources = yield* readTemplateAnswers({ flags, cwd, operation: "create-git" });
  const name = yield* projectName(flags);
  if (input.locator.startsWith("plugin:"))
    return yield* new TemplateSourceError({
      kind: "plugin-template-unavailable",
      message: "Plugin template contributions are unavailable in this release.",
      remediation: "Choose a bundled template or a reviewed Git template.",
    });
  const explicitIndex = input.locator.startsWith("index:");
  const nameInput = explicitIndex ? input.locator.slice("index:".length) : input.locator;
  const sourceLocator = parseLocalSourceLocator(nameInput);
  const indexName = sourceLocator?.kind === "bare" ? sourceLocator.name : undefined;
  if (explicitIndex && indexName === undefined)
    return yield* new TemplateSourceError({
      kind: "index-invalid-name",
      message: "The reviewed index template name is invalid.",
      remediation: "Use index:<name> with lowercase letters, digits and hyphens.",
    });
  const { store } = yield* retainedRecipeSourceStore();
  const session = yield* store.session;
  const acquired =
    indexName === undefined
      ? yield* acquireTemplate(session, input.locator)
      : yield* Effect.gen(function* () {
          const index = yield* loadReviewedIndex(input.indexUrl, { optionalDefault: false });
          const entry = index?.lookup(indexName);
          if (
            entry?.status !== "found" ||
            entry.entry.kind !== "template" ||
            entry.entry.locator.kind !== "git"
          )
            return yield* new TemplateSourceError({
              kind: "index-missing",
              message: "No reviewed Git template matches this name.",
              remediation: "Check the reviewed index or choose an explicit Git template locator.",
            });
          const { locator, runnableDigest } = entry.entry;
          const snapshot = yield* session.materializeGit(
            { url: locator.url, commit: locator.commit },
            { repair: true },
          );
          const inspected = yield* inspectTemplate(snapshot.root, locator.subdir);
          if (
            snapshot.pin.commit !== locator.commit ||
            templateRunnableDigest(inspected.template) !== runnableDigest
          )
            return yield* new TemplateSourceError({
              kind: "index-mismatch",
              message: "The acquired template does not match its reviewed pin and digest.",
              remediation: "Check the index entry and published source.",
            });
          return {
            ...inspected,
            root: snapshot.root,
            source: {
              kind: "index" as const,
              url: locator.url,
              commit: locator.commit,
              ...(locator.subdir === undefined ? {} : { subdir: locator.subdir }),
            },
          };
        });
  const { root, source, template, inventory } = acquired;
  const { id, version, title, description, questions } = template;
  const { questions: described, known } = yield* describeQuestions(questions);
  const { destination: suppliedDestination, named } = yield* bindTemplateTokens(known, {
    tokens: input.tokens,
    operation: "create-git",
  });
  const options = { ...answerSources, explicit: { ...answerSources.explicit, ...named } };
  const suggestedDestination = suppliedDestination ?? name;
  const target = describe
    ? undefined
    : yield* resolveGitDestination(cwd, suggestedDestination, id, input.picking);
  const destination = target?.destination ?? resolve(cwd, suggestedDestination ?? id);
  const common = {
    source,
    template: { id, version, title, description },
    questions: described,
    destination,
    mode: "new" as const,
  };
  if (target === undefined)
    return {
      ...common,
      status: "described" as const,
      files: inventory.map(({ path, rendered }) => ({ path, rendered })),
    };
  yield* assertNoTemplateRun(target.root);
  if (Object.keys(options.explicit).some((key) => !questions.some(({ name }) => name === key)))
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "answer",
      reason: "unknown",
      message: "The template does not declare one of the supplied answers.",
      remediation: "Use --describe to list question names.",
    });
  for (const { path } of inventory) yield* checkOutput(target.root, path);
  const nonInteractive = input.machine || flags["no-interactive"] === true || (yield* Renderer).id === "json";
  const interaction = yield* InteractionService;
  const answers = yield* interaction.promptAll(questions, {
    answers: options.explicit,
    cwd,
    yes: options.yes,
    mode: nonInteractive ? "non-interactive" : options.mode,
  });
  const prepared = yield* prepareTemplateFiles(root, inventory, {
    answers,
    mode: common.mode,
    destination: { name: basename(destination), path: destination },
    template: { id, version },
  });
  const files = prepared.map(({ path, content, action }) => ({
    path,
    rendered: action === "render",
    digest: sha256Hex(content),
    byteLength: content.byteLength,
  }));
  if (dryRun) return { ...common, status: "planned" as const, files };
  const previewDestination = suggestedDestination ?? (input.picking ? target.destination : id);
  const previewCommand = `lando create ${quoteShellArg(input.locator)} ${quoteShellArg(previewDestination)} --dry-run`;
  const consent = yield* authorize(
    {
      source: {
        provenance: ["remote"],
        locator: source.subdir ? `${source.url}#${source.subdir}` : source.url,
        revision: source.commit,
        runnableDigest: templateRunnableDigest(template),
      },
      target: { canonicalDestination: target.root, mode: common.mode, occupancy: "missing-or-empty" },
      actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
      authority: { kind: "resolved", fingerprint: sha256Hex(canonicalJson(files)) },
    },
    { yes: options.yes, trust: flags.trust === true, nonInteractive },
    { template: { id, version, title }, files, previewCommand },
  );
  yield* publish(target.root, prepared, verifyGitDestination(target));
  return { ...common, status: "created" as const, consent, files };
});

export const renderGitCreateResult = (result: typeof GitCreateResult.Type, ctx?: RenderContext) => {
  const sections = [
    ...(result.status === "described" && result.questions.length > 0
      ? [
          uiSection("questions", [
            uiRows(
              result.questions.map((q) => {
                const argument = q.flag ? `--${q.flag}` : `--answer ${q.address}=…`;
                const initial = q.default === undefined ? "" : ` (default: ${q.default})`;
                return {
                  label: escapeDiagnosticText(argument),
                  value: escapeDiagnosticText(`${q.message}${initial}`),
                };
              }),
            ),
          ]),
        ]
      : []),
    uiSection(result.status === "created" ? "created files" : "planned files", [
      uiDiff(
        result.files.map((entry) => ({
          kind: "add" as const,
          path: escapeDiagnosticText(entry.path),
          ...(entry.rendered ? { after: "rendered" } : {}),
        })),
        { empty: "(none)" },
      ),
    ]),
  ];
  return renderUiResult(
    uiDocument({
      title: escapeDiagnosticText(result.template.title),
      tone: result.status === "created" ? "ok" : "info",
      subtitle: escapeDiagnosticText(`${result.template.id}@${result.template.version}`),
      blocks: [
        ...(result.status === "planned"
          ? [uiCallout("Dry run — no files were written.", { tone: "warn", title: "Preview" })]
          : []),
        uiKv([
          {
            label: "source",
            value: escapeDiagnosticText(`${result.source.url} at ${result.source.commit}`),
          },
          { label: "destination", value: escapeDiagnosticText(result.destination) },
        ]),
      ],
      sections,
      footer: `${result.files.length} ${result.files.length === 1 ? "file" : "files"}`,
    }),
    ctx,
    () =>
      [
        `${result.template.title} (${result.template.id}@${result.template.version})`,
        `${result.source.url} at ${result.source.commit}`,
        ...(result.status === "described"
          ? result.questions.map((q) => {
              const argument = q.flag ? `--${q.flag}` : `--answer ${q.address}=…`;
              const initial = q.default === undefined ? "" : ` (default: ${q.default})`;
              return `  ${argument}: ${q.message}${initial}`;
            })
          : []),
        `${result.status === "created" ? "Created" : "Would create"} in ${result.destination}:`,
        ...result.files.map((entry) => `  ${entry.path}${entry.rendered ? " (rendered)" : ""}`),
      ]
        .map((line) => escapeDiagnosticText(line))
        .join("\n"),
  );
};
