import { basename, resolve } from "node:path";
import { type TemplateConsentScope, decideTemplateConsent } from "@lando/engine/templates/consent-policy";
import { TemplateQuestion } from "@lando/scaffold/template";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { CliInvocation } from "../../runtime/invocation-context";
import { inspectDestination, publishTemplate } from "../../templates/destination";
import { acquireTemplate, prepareTemplateFiles } from "../../templates/source";
import { confirmThroughInteraction } from "../require-confirmation";

const summary = {
  template: Schema.Struct({
    id: Schema.String,
    version: Schema.String,
    title: Schema.String,
    description: Schema.String,
  }),
  source: Schema.Struct({
    kind: Schema.Literal("git"),
    url: Schema.String,
    commit: Schema.String,
    subdir: Schema.optionalKey(Schema.String),
  }),
  mode: Schema.Literal("new"),
  destination: Schema.String,
  questions: Schema.Array(TemplateQuestion),
};
const file = { path: Schema.String, rendered: Schema.Boolean };
const plan = {
  ...summary,
  files: Schema.Array(Schema.Struct({ ...file, digest: Schema.String, byteLength: Schema.Number })),
};
export const CreateResult = Schema.Union([
  Schema.Struct({
    ...summary,
    status: Schema.Literal("described"),
    files: Schema.Array(Schema.Struct(file)),
  }),
  Schema.Struct({ ...plan, status: Schema.Literal("planned") }),
  Schema.Struct({ ...plan, status: Schema.Literal("created"), consent: Schema.String }),
]);

interface CreateOptions {
  readonly locator: string;
  readonly destination: string | undefined;
  readonly describe: boolean;
  readonly dryRun: boolean;
  readonly answers: Readonly<Record<string, string>>;
  readonly cli: boolean;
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

const consentRequired = (reason: string, trustReasons: readonly string[] = []) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The Git template was not approved. No project files were written.",
    remediation:
      "Review with `lando create <git-locator> [destination] --dry-run`, then run the CLI with --yes to approve.",
  });

const authorize = Effect.fnUntraced(function* (scope: TemplateConsentScope, options: CreateOptions) {
  const interaction = yield* InteractionService;
  const decision = decideTemplateConsent(scope, {
    canPrompt: !options.nonInteractive && (yield* interaction.isInteractive),
    ...(options.trust
      ? { request: { kind: "trust" as const } }
      : options.yes
        ? { request: { kind: "yes" as const } }
        : {}),
  });
  if (decision.kind === "allow") return decision.via;
  if (decision.kind === "deny") return yield* consentRequired(decision.reason, decision.trustReasons);
  const response = yield* confirmThroughInteraction(
    interaction,
    `Create files in ${scope.target.canonicalDestination} from ${scope.source.locator} at ${scope.source.revision}?`,
  );
  const review = decideTemplateConsent(scope, {
    request: { kind: "review", binding: decision.binding, accepted: response === "accepted" },
  });
  if (review.kind !== "allow") return yield* consentRequired(response, review.trustReasons);
  return review.via;
});

export const createProject = Effect.fn("Template.create")(function* (options: CreateOptions) {
  if (!options.cli) return yield* consentRequired("caller-not-authorized");
  const { cwd } = yield* CliInvocation;
  const { store } = yield* retainedRecipeSourceStore();
  const session = yield* store.session;
  const { root, source, template, inventory } = yield* acquireTemplate(session, options.locator);
  const { id, version, title, description, questions } = template;
  const destination = resolve(cwd, options.destination ?? id);
  const common = {
    source,
    template: { id, version, title, description },
    questions,
    destination,
    mode: "new" as const,
  };
  if (options.describe)
    return {
      ...common,
      status: "described" as const,
      files: inventory.map(({ path, rendered }) => ({ path, rendered })),
    };
  const target = yield* inspectDestination(destination);
  if (Object.keys(options.answers).some((key) => !questions.some(({ name }) => name === key)))
    return yield* new CommandInputValidationError({
      target: "apps:create",
      kind: "flag",
      field: "answer",
      reason: "unknown",
      message: "The template does not declare one of the supplied answers.",
      remediation: "Use --describe to list question names.",
    });
  const nonInteractive = options.nonInteractive || (yield* Renderer).id === "json";
  const interaction = yield* InteractionService;
  const answers = yield* interaction.promptAll(questions, {
    answers: options.answers,
    cwd,
    yes: options.yes,
    mode: nonInteractive ? "non-interactive" : "auto",
  });
  const prepared = yield* prepareTemplateFiles(root, inventory, {
    answers,
    mode: common.mode,
    destination: { name: basename(destination), path: destination },
    template: { id, version },
  });
  const files = prepared.map(({ path, rendered, digest, byteLength }) => ({
    path,
    rendered,
    digest,
    byteLength,
  }));
  if (options.dryRun) return { ...common, status: "planned" as const, files };
  const consent = yield* authorize(
    {
      source: {
        provenance: ["remote"],
        locator: source.subdir ? `${source.url}#${source.subdir}` : source.url,
        revision: source.commit,
        runnableDigest: sha256Hex(canonicalJson(template)),
      },
      target: { canonicalDestination: target.root, mode: common.mode, occupancy: "missing-or-empty" },
      actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
      authority: { kind: "resolved", fingerprint: sha256Hex(canonicalJson(files)) },
    },
    { ...options, nonInteractive },
  );
  yield* publishTemplate(target, prepared);
  return { ...common, status: "created" as const, consent, files };
}, Effect.scoped);

export const renderCreateResult = (result: typeof CreateResult.Type) =>
  [
    `${result.template.title} (${result.template.id}@${result.template.version})`,
    `${result.source.url} at ${result.source.commit}`,
    ...(result.status === "described"
      ? result.questions.map(
          (q) => `  ${q.name}: ${q.message}${q.default === undefined ? "" : ` (default: ${q.default})`}`,
        )
      : []),
    `${result.status === "created" ? "Created" : "Would create"} in ${result.destination}:`,
    ...result.files.map((entry) => `  ${entry.path}${entry.rendered ? " (rendered)" : ""}`),
  ].join("\n");
