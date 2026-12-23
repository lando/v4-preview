import type { TemplateConsentScope } from "@lando/engine/templates/consent-policy";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { uiCode, uiDocument, uiKv, uiList, uiSection } from "@lando/sdk/ui";
import { type Context, Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { renderUiResult } from "../ui-render";

const TEMPLATE_CONSENT_FILE_LIMIT = 10;

interface TemplateConsentReview {
  readonly template: { readonly id: string; readonly version: string; readonly title: string };
  readonly scope: TemplateConsentScope;
  readonly files: readonly { readonly path: string; readonly action: string }[];
  readonly trustReasons: readonly string[];
}

type TemplateConsentChoice = "cancel" | "once" | "trust";
type TemplateConsentPromptResult = TemplateConsentChoice | "declined" | "unavailable";

const sourceText = (scope: TemplateConsentScope): string =>
  scope.source.revision === undefined
    ? scope.source.locator
    : `${scope.source.locator} at ${scope.source.revision}`;

const fileLabel = (file: { readonly path: string; readonly action: string }): string =>
  `${file.path}${file.action === "render" ? " (rendered)" : ""}`;

const fileNoun = (count: number): string => (count === 1 ? "file" : "files");

/** Bounded summary of what a template would write, rendered before the terminal choice. */
export const renderTemplateConsentReview = (input: {
  readonly review: TemplateConsentReview;
  readonly decorated: boolean;
  readonly columns?: number;
  readonly redact: (value: string) => string;
}): string => {
  const { review, redact } = input;
  const title = "Template approval";
  const fields = [
    {
      label: "Template",
      value: `${review.template.title} (${review.template.id}@${review.template.version})`,
    },
    { label: "Source", value: sourceText(review.scope) },
    { label: "Destination", value: review.scope.target.canonicalDestination },
  ];
  const count = review.files.length;
  const filesHeading = `Files (${count})`;
  const noFiles = "No output files.";
  const shown = review.files.slice(0, TEMPLATE_CONSENT_FILE_LIMIT);
  const remaining = count - shown.length;
  const fileLines = shown.map(fileLabel);
  if (remaining > 0) fileLines.push(`... and ${remaining} more ${fileNoun(remaining)}`);
  if (input.decorated) {
    const doc = uiDocument({
      title,
      tone: "info",
      blocks: [uiKv(fields.map(({ label, value }) => ({ label: label.toLowerCase(), value })))],
      sections: [
        uiSection("Files", [count === 0 ? uiList([noFiles]) : uiCode(fileLines.join("\n"))]),
        ...(review.trustReasons.length === 0
          ? []
          : [
              uiSection("Trust reasons", [
                uiList(
                  review.trustReasons.map((reason) => escapeDiagnosticText(reason)),
                  { style: "bullet" },
                ),
              ]),
            ]),
      ],
      ...(count === 0 ? {} : { footer: `${count} ${fileNoun(count)} will be written` }),
    });
    return `${renderUiResult(doc, {
      mode: "lando",
      format: "text",
      columns: input.columns,
      isTTY: true,
      colorMode: "auto",
      redact,
    })}\n\n`;
  }
  const safe = (value: string) => redact(escapeDiagnosticText(value));
  const lines = [
    title,
    ...fields.flatMap(({ label, value }) => ["", label, `  ${safe(value)}`]),
    "",
    filesHeading,
    ...(count === 0 ? [`  ${noFiles}`] : fileLines.map((line) => `  ${safe(line)}`)),
    ...(review.trustReasons.length === 0
      ? []
      : ["", "Trust reasons", ...review.trustReasons.map((reason) => `  ${safe(reason)}`)]),
  ];
  return `${lines.join("\n")}\n\n`;
};

const selectConsent = Effect.fnUntraced(function* (
  interaction: Context.Service.Shape<typeof InteractionService>,
  allowRemember: boolean,
): Effect.fn.Return<TemplateConsentPromptResult> {
  if (!(yield* interaction.isInteractive)) return "unavailable" as const;
  return yield* interaction
    .select<TemplateConsentChoice>({
      name: "consent",
      message: "Approve writing these template files?",
      default: "cancel",
      choices: [
        { value: "cancel", label: "Cancel" },
        { value: "once", label: "Approve once" },
        ...(allowRemember ? [{ value: "trust" as const, label: "Approve and trust this revision" }] : []),
      ],
    })
    .pipe(
      Effect.map((value): TemplateConsentPromptResult => value),
      Effect.catch((error) => {
        switch (error._tag) {
          case "InteractionRequiredError":
          case "InteractionUnavailableError":
            return Effect.succeed("unavailable" as const);
          case "InteractionCancelledError":
          case "PromptValidationError":
            return Effect.succeed("declined" as const);
          default:
            return error satisfies never;
        }
      }),
      Effect.scoped,
    );
});

/** Render the bounded summary to stderr, then ask for one of the three approval choices. */
export const promptTemplateConsent = Effect.fnUntraced(function* (input: {
  readonly review: TemplateConsentReview;
}): Effect.fn.Return<TemplateConsentPromptResult, never, Renderer | InteractionService> {
  const renderer = yield* Renderer;
  const interaction = yield* InteractionService;
  const invocation = yield* CliInvocation;
  const redaction = yield* Effect.serviceOption(RedactionService);
  const scoped = { sourceEnv: invocation.env };
  const redactor =
    redaction._tag === "Some"
      ? yield* redaction.value.forProfile("secrets", scoped)
      : createStandaloneRedactor("secrets", scoped);
  yield* renderer.output.stderr(
    renderTemplateConsentReview({
      review: input.review,
      decorated: renderer.id === "lando" && renderer.capabilities.color,
      ...(invocation.io.terminalColumns === undefined ? {} : { columns: invocation.io.terminalColumns }),
      redact: redactor.redactString,
    }),
  );
  return yield* selectConsent(interaction, input.review.trustReasons.length === 0);
});
