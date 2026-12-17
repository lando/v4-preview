import { basename, resolve } from "node:path";
import { assertNoTemplateRun } from "@lando/engine/template-run/journal";
import { type TemplateConsentScope, decideTemplateConsent } from "@lando/engine/templates/consent-policy";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import { CliInvocation } from "../../runtime/invocation-context";
import { confirmThroughInteraction } from "../require-confirmation";
import { TemplateSourceError, checkOutput, publish } from "../templates/files";
import { inspectDestination, verifyGitDestination } from "../templates/git-destination";
import {
  GitTemplateQuestion,
  acquireTemplate,
  inspectTemplate,
  prepareTemplateFiles,
} from "../templates/git-source";
import { acquirePluginTemplate } from "../templates/plugin-source";
import {
  bindTemplateTokens,
  describeQuestions,
  projectName,
  readTemplateAnswers,
} from "../templates/questions";
import { loadReviewedIndex } from "../templates/reviewed-index";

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
  source: Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["git", "index"]),
      url: Schema.String,
      commit: Schema.String,
      subdir: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({
      kind: Schema.Literal("plugin"),
      name: Schema.String,
      id: Schema.String,
      revision: Schema.String,
    }),
  ]),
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
  Schema.Struct({ ...plan, status: Schema.Literal("created"), consent: Schema.String }),
]);

interface GitCreateInput {
  readonly locator: string;
  readonly tokens: readonly string[];
  readonly flags: Readonly<Record<string, unknown>>;
  readonly cli: boolean;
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

const consentRequired = (reason: string, trustReasons: readonly string[] = []) =>
  new TemplateConsentRequiredError({
    reason,
    trustReasons,
    message: "The Git template was not approved. No project files were written.",
    remediation:
      "Review with `lando create <git-locator> [destination] --dry-run`, then run the CLI with --yes to approve.",
  });

const authorize = Effect.fnUntraced(function* (scope: TemplateConsentScope, options: ConsentOptions) {
  const interaction = yield* InteractionService;
  const decision = decideTemplateConsent(scope, {
    canPrompt: !options.nonInteractive && (yield* interaction.isInteractive),
    ...(options.trust
      ? { request: { kind: "trust" as const } }
      : options.yes
        ? { request: { kind: "yes" as const } }
        : {}),
  });
  switch (decision.kind) {
    case "allow":
      return decision.via;
    case "deny":
      return yield* consentRequired(decision.reason, decision.trustReasons);
    case "prompt": {
      const response = yield* confirmThroughInteraction(
        interaction,
        `Create files in ${escapeDiagnosticText(scope.target.canonicalDestination)} from ${escapeDiagnosticText(scope.source.locator)} at ${scope.source.revision}?`,
      );
      const review = decideTemplateConsent(scope, {
        request: { kind: "review", binding: decision.binding, accepted: response === "accepted" },
      });
      if (review.kind !== "allow") return yield* consentRequired(response, review.trustReasons);
      return review.via;
    }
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
  const { store } = yield* retainedRecipeSourceStore();
  const session = yield* store.session;
  const explicitIndex = input.locator.startsWith("index:");
  const indexName = explicitIndex
    ? input.locator.slice("index:".length)
    : /^[a-z0-9][a-z0-9-]*$/u.test(input.locator)
      ? input.locator
      : undefined;
  const plugin =
    input.locator.startsWith("plugin:") || (!explicitIndex && indexName !== undefined)
      ? yield* acquirePluginTemplate(input.locator)
      : undefined;
  const acquired =
    plugin ??
    (indexName === undefined
      ? yield* acquireTemplate(session, input.locator)
      : yield* Effect.gen(function* () {
          const entry = (yield* loadReviewedIndex()).lookup(indexName);
          if (
            entry.status !== "found" ||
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
            sha256Hex(canonicalJson(inspected.template)) !== runnableDigest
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
        }));
  const { root, source, template, inventory } = acquired;
  const { id, version, title, description, questions } = template;
  const { questions: described, known } = yield* describeQuestions(questions);
  const { destination: suppliedDestination, named } = yield* bindTemplateTokens(known, {
    tokens: input.tokens,
    operation: "create-git",
  });
  const options = { ...answerSources, explicit: { ...answerSources.explicit, ...named } };
  const destination = resolve(cwd, suppliedDestination ?? name ?? id);
  const common = {
    source,
    template: { id, version, title, description },
    questions: described,
    destination,
    mode: "new" as const,
  };
  if (describe)
    return {
      ...common,
      status: "described" as const,
      files: inventory.map(({ path, rendered }) => ({ path, rendered })),
    };
  const target = yield* inspectDestination(destination);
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
  const consent = yield* authorize(
    {
      source: {
        provenance: ["remote"],
        locator:
          source.kind === "plugin"
            ? `plugin:${source.name}/${source.id}`
            : source.subdir
              ? `${source.url}#${source.subdir}`
              : source.url,
        revision: source.kind === "plugin" ? source.revision : source.commit,
        runnableDigest: sha256Hex(canonicalJson(template)),
      },
      target: { canonicalDestination: target.root, mode: common.mode, occupancy: "missing-or-empty" },
      actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
      authority: { kind: "resolved", fingerprint: sha256Hex(canonicalJson(files)) },
    },
    { yes: options.yes, trust: flags.trust === true, nonInteractive },
  );
  yield* publish(target.root, prepared, verifyGitDestination(target));
  return { ...common, status: "created" as const, consent, files };
});

export const renderGitCreateResult = (result: typeof GitCreateResult.Type) =>
  [
    `${result.template.title} (${result.template.id}@${result.template.version})`,
    result.source.kind === "plugin"
      ? `plugin:${result.source.name}/${result.source.id} at ${result.source.revision}`
      : `${result.source.url} at ${result.source.commit}`,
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
    .join("\n");
