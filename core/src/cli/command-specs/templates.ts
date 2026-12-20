import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { canonicalMissingAppRoot } from "@lando/engine/operations/app-mutation-lock";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { assertNoTemplateRun, withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { CORE_VERSION } from "@lando/engine/version";
import { satisfiesRange } from "@lando/landofile/version-constraint";
import { parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import { TemplateChecks, TemplateRequires, incompatibleLandoVersion } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { CommandInputValidationError, InteractionRequiredError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { PromptAnswer, TemplateSource } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { uiCallout, uiDiff, uiDocument, uiKv, uiList, uiSection, uiTable } from "@lando/sdk/ui";
import { Context, Effect, Option, Predicate, Schema } from "effect";
import { makePromiseInteractionPrompter } from "../../interaction/prompter";
import { CliInvocation } from "../../runtime/invocation-context";
import { RefreshPluginGraph } from "../../runtime/refresh-plugin-graph";
import { builtInMeta } from "../built-in-command-meta";
import { GitCreateResult, createGitProject, renderGitCreateResult } from "../commands/create";
import { pluginAdd } from "../commands/plugin-add";
import { isMachineResultFormat } from "../format-flags";
import { resolveNonInteractive } from "../prompts/answer-flags";
import type { LandoCommandSpec } from "../spec/command-spec";
import { commandResultFormat, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";
import {
  TemplateConflictError,
  TemplateTargetError,
  checkOutputPath,
  conflict,
  loadTemplate,
  observeDestination,
  publish,
  publishInPlace,
  sameDestination,
  templateBatchRequest,
  templateBatches,
} from "../templates/files";
import { planFiles } from "../templates/plan";
import { hasPendingPluginPublication, planPluginFiles, publishPluginFiles } from "../templates/plugin";
import { templateProjectContext } from "../templates/project";
import {
  DescribedQuestion,
  describeTemplateQuestions,
  projectName,
  resolveTemplatePrompts,
  templateArguments,
  templateUsageError,
} from "../templates/questions";
import { missingPlugin, missingTemplatePlugins } from "../templates/requirements";
import { loadReviewedIndex } from "../templates/reviewed-index";
import { uiDocumentResult } from "../ui-render";

const identity = {
  id: Schema.String,
  version: Schema.String,
  source: Schema.Literals(["local", "bundled"]),
};
const Description = Schema.Struct({
  ...identity,
  title: Schema.String,
  description: Schema.String,
  target: Schema.String,
  extends: Schema.optionalKey(Schema.String),
  extendsSource: Schema.optionalKey(Schema.Literals(["local", "bundled"])),
  questions: Schema.Array(DescribedQuestion),
  values: Schema.Record(Schema.String, Schema.String),
  checks: TemplateChecks,
  requires: TemplateRequires,
  landoCompatibility: Schema.optionalKey(
    Schema.Struct({
      runningVersion: Schema.String.annotate({ description: "Installed Lando core version." }),
      satisfied: Schema.Boolean.annotate({ description: "Whether this Lando satisfies the required range." }),
    }).annotate({ description: "Compatibility with the declared Lando version requirement." }),
  ),
  steps: TemplateSource.fields.steps.schema.annotate({
    description: "Ordered template steps including implicit files steps and default directories.",
  }),
});
const CreateResult = Schema.Struct({
  ...identity,
  mode: Schema.Literals(["new", "add"]),
  instance: Schema.String,
  destination: Schema.String,
  dryRun: Schema.Boolean,
  valid: Schema.Literal(true),
  answers: Schema.Record(Schema.String, PromptAnswer),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      action: Schema.Literals(["render", "copy", "merge"]),
      digest: Schema.String,
      replaced: Schema.Boolean,
    }),
  ),
  steps: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(["files", "message", "template", "lando"]),
      status: Schema.Literals(["planned", "completed", "skipped"]),
    }),
  ),
  messages: Schema.Array(Schema.String),
  backups: Schema.Array(Schema.String),
  started: Schema.Literal(false),
  fragments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        root: Schema.String,
        included: Schema.Boolean,
      }),
    ),
  ),
});
const ResultSchema = Schema.Union([Description, CreateResult]);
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
const CreateCommandResult = Schema.Union([
  Description,
  CreateResult,
  GitCreateResult,
  CheckpointInspection,
  ManagedCheckpointExport,
]);
const templateCatalog = Effect.fnUntraced(function* (indexUrl: string | undefined) {
  const { listBundledTemplates } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
  const bundled = listBundledTemplates();
  const indexed = yield* loadReviewedIndex(indexUrl, { optionalDefault: true });
  const claimed = new Set(bundled.map(({ id }) => id));
  const templates = bundled.map(({ id, title }) => ({ id, title, locator: id }));
  const shadowed: string[] = [];
  for (const { kind, name, summary, locator } of indexed?.entries ?? []) {
    if (kind !== "template" || locator.kind !== "git") continue;
    if (claimed.has(name)) shadowed.push(name);
    else templates.push({ id: name, title: summary, locator: `index:${name}` });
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
        ...(shadowed.length === 0 ? {} : { shadowed }),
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
const targetError = () =>
  new TemplateTargetError({
    message: "The template does not support this mode or destination.",
    remediation:
      "Use a new-project template and a missing or empty destination. This command does not support --add.",
  });

const approvedPaths = (input: unknown) => (Schema.is(Schema.Array(Schema.String))(input) ? input : []);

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
    nativePrompt:
      Predicate.isObject(input) &&
      "hostIo" in input &&
      input.hostIo === "cli" &&
      !isMachineResultFormat(commandResultFormat(input)),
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
  const { templates } = yield* templateCatalog(indexUrl);
  if (templates.length === 0) return yield* missingTemplate();
  return yield* interaction.select({
    name: "template",
    message: "Pick a template",
    choices: templates.map(({ id, title, locator }) => ({
      value: locator,
      label: escapeDiagnosticText(`${title} (${id})`),
    })),
  });
});

type OccupiedDestinationPolicy =
  | "conflict"
  | "report-pending-update"
  | "bundled-plugin-retry"
  | "export-checkpoint";

const resolveDestination = Effect.fnUntraced(function* (
  cwd: string,
  suppliedPath: string | undefined,
  { picking, onOccupied }: { readonly picking: boolean; readonly onOccupied: OccupiedDestinationPolicy },
) {
  const inspect = Effect.fnUntraced(function* (requested: string) {
    const original = yield* observeDestination(requested);
    const destination = yield* canonicalMissingAppRoot(requested);
    const canonical = requested === destination ? original : yield* observeDestination(destination);
    if (
      original.identity === undefined
        ? canonical.identity !== undefined
        : canonical.identity === undefined || !sameDestination(original.identity, canonical.identity)
    )
      return yield* conflict(requested);
    const occupied =
      original.status === "occupied" ? requested : canonical.status === "occupied" ? destination : undefined;
    const recovering =
      occupied !== undefined &&
      onOccupied === "bundled-plugin-retry" &&
      (yield* hasPendingPluginPublication(destination));
    return {
      destination,
      identity: recovering ? undefined : canonical.identity,
      conflictPath: recovering || onOccupied === "export-checkpoint" ? undefined : occupied,
      recovering,
    };
  });
  if (suppliedPath !== undefined || !picking) {
    const result = yield* inspect(resolve(cwd, suppliedPath ?? "."));
    if (result.conflictPath === undefined) return result;
    if (onOccupied === "report-pending-update") {
      yield* assertNoTemplateRun(result.destination);
      const batches = yield* templateBatches();
      // Unreadable private state leaves the ordinary occupancy diagnostic in place.
      const journal = yield* batches.readJournal(result.destination).pipe(Effect.orElseSucceed(() => null));
      if (journal?.state === "committing" && journal.root === result.destination)
        return yield* new TemplateConflictError({
          path: result.conflictPath,
          message: "Lando recorded a pending file update for this path. The update may have written files.",
          remediation:
            "Leave the destination and Lando's private state in place. To continue now, choose another empty directory.",
        });
    }
    return yield* conflict(result.conflictPath);
  }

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
    const result = yield* inspect(resolve(cwd, answer));
    if (result.conflictPath === undefined) return result;
    message = "That folder is not empty. Enter a new or empty folder.";
  }
});

class TemplatePluginContinuationError extends Schema.TaggedError<TemplatePluginContinuationError>()(
  "TemplatePluginContinuationError",
  {
    message: Schema.String,
    remediation: Schema.String,
    recordedPlugins: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        version: Schema.String,
        status: Schema.Literals(["active", "inactive", "unverified"]),
      }),
    ),
    failureCode: Schema.optionalKey(Schema.String),
  },
) {}

const runTemplate = Effect.fn("Template.create")(function* (
  { ref, tokens, flags, nativePrompt }: ReturnType<typeof request> & { readonly ref: string },
  operation: "create" | "describe" | "validate",
  picking: boolean,
) {
  const { cwd, io, requiredPluginRegistry } = yield* CliInvocation;
  const mode = "new" as const;
  const template = yield* loadTemplate(ref, cwd, homedir());
  const { source } = template;
  const { id, title, description, version, target, values, requires } = source;
  const describing = operation === "describe" || flags.describe === true;
  const landoCompatibility =
    requires?.lando === undefined
      ? undefined
      : {
          runningVersion: CORE_VERSION,
          satisfied: satisfiesRange(CORE_VERSION, requires.lando),
        };
  if (!describing && requires?.lando !== undefined && landoCompatibility?.satisfied === false)
    return yield* incompatibleLandoVersion(requires.lando, CORE_VERSION);
  const { questions, known, mapped } = yield* describeTemplateQuestions(template);
  const identity = { id, version, source: template.kind };
  if (describing)
    return {
      ...identity,
      title,
      description,
      target,
      ...(template.kind === "local" && template.parent
        ? { extends: template.parent.source.id, extendsSource: template.parent.kind }
        : {}),
      questions,
      values,
      steps: source.steps,
      ...(source.checks === undefined ? {} : { checks: source.checks }),
      ...(requires === undefined ? {} : { requires }),
      ...(landoCompatibility === undefined ? {} : { landoCompatibility }),
    };
  if (target === "existing") return yield* targetError();
  const options = yield* templateArguments(known, { flags, tokens, cwd, operation });
  for (const answer of Object.keys(options.explicit)) {
    const step = mapped.get(answer);
    if (step !== undefined)
      return yield* templateUsageError(
        operation,
        `Question ${answer} is mapped by template step ${step} and cannot be overridden.`,
        `Supply the parent questions used by the mapping, or change the answers mapping on step ${step}.`,
      );
    if (!questions.some((question) => question.address === answer))
      return yield* templateUsageError(operation, `Unknown question ${answer}.`);
  }
  const name = yield* projectName(flags);
  const dryRun = operation === "validate" || flags["dry-run"] === true;
  const bundledPlugin = template.kind === "bundled" && id === "plugin";
  const withExportCheckpoint = flags["checkpoint-for-export"] === true;
  if (
    withExportCheckpoint &&
    (template.kind !== "local" ||
      template.parent !== undefined ||
      questions.length > 0 ||
      source.lando !== undefined ||
      Object.keys(values ?? {}).length > 0)
  )
    return yield* templateUsageError(
      operation,
      "Export checkpoints require a standalone local template with static files and no answers.",
    );
  let onOccupied: OccupiedDestinationPolicy = "conflict";
  if (withExportCheckpoint) onOccupied = "export-checkpoint";
  else if (bundledPlugin && !dryRun) onOccupied = "bundled-plugin-retry";
  else if (operation === "create" && !picking && template.kind === "local")
    onOccupied = "report-pending-update";
  const {
    destination,
    identity: destinationIdentity,
    recovering,
  } = yield* resolveDestination(cwd, options.destination ?? name, { picking, onOccupied });
  const instance = name ?? basename(destination);
  if (!instance || /[\r\n]/u.test(instance))
    return yield* Effect.fail(
      new TemplateTargetError({
        message: "The destination does not provide a valid project name.",
        remediation: "Choose a destination with a single-line name or pass --name.",
      }),
    );
  yield* assertNoTemplateRun(destination);
  if (withExportCheckpoint && destinationIdentity === undefined)
    return yield* templateUsageError(
      operation,
      "Export checkpoint approval requires an existing destination.",
    );
  const project = yield* templateProjectContext(destination, destinationIdentity);
  const { root, children, answers } = yield* resolveTemplatePrompts(
    template,
    {
      template: { id, version },
      mode,
      instance,
      destination: { path: destination, name: basename(destination) },
      host: { os: process.platform, arch: process.arch },
      ...project,
    },
    {
      ...options,
      ...(dryRun || flags["no-interactive"] === true || !nativePrompt ? {} : { editorCwd: cwd }),
    },
  );
  const recordedPlugins = new Map<
    string,
    { version: string; status: "active" | "inactive" | "unverified" }
  >();
  let publicationStarted = false;
  return yield* Effect.gen(function* () {
    const verifyOutput = recovering ? checkOutputPath : undefined;
    const plan = planFiles(root, children, verifyOutput);
    const canInstall =
      !dryRun &&
      operation === "create" &&
      nativePrompt &&
      flags.yes !== true &&
      flags.trust !== true &&
      flags["no-interactive"] !== true &&
      !resolveNonInteractive({ isTTY: io.stdinIsTTY === true });
    // Keep the existing plan-first diagnostics for invocations that cannot install.
    const initialPlan = canInstall ? undefined : yield* plan;
    const applications = [root, ...children.values()];
    const requirements = missingTemplatePlugins(
      applications,
      operation === "validate" || flags["dry-run"] !== true,
    );
    const missing = yield* requirements;
    const firstMissing = missing[0];
    let refreshed = Context.empty();
    if (firstMissing !== undefined) {
      if (!canInstall) return yield* missingPlugin(firstMissing);
      const refresh = yield* Effect.serviceOption(RefreshPluginGraph);
      if (Option.isNone(refresh)) return yield* missingPlugin(firstMissing);
      const interaction = yield* InteractionService;
      if (!(yield* interaction.isInteractive)) return yield* missingPlugin(firstMissing);
      let graph = yield* PluginContributionGraph;
      const activated = new Map<string, { version: string; path: string }>();
      for (const spec of missing) {
        const installed = yield* pluginAdd({
          spec,
          requiredPackage: spec,
          ...(requiredPluginRegistry === undefined ? {} : { npmRegistry: requiredPluginRegistry }),
          interaction: makePromiseInteractionPrompter(interaction),
        });
        recordedPlugins.set(spec, { version: installed.pluginVersion, status: "unverified" });
        if (installed.entry === undefined) return yield* missingPlugin(spec);
        // pluginAdd returns the installed package directory in entry, including manifest-only packages.
        const packageRoot = installed.entry;
        const path = yield* Effect.tryPromise({
          try: () => realpath(packageRoot),
          catch: () => missingPlugin(spec),
        });
        activated.set(spec, { version: installed.pluginVersion, path });
        refreshed = yield* refresh.value.refresh;
        graph = Context.getUnsafe(refreshed, PluginContributionGraph);
        for (const [name, identity] of activated) {
          const active = graph.plugins.some(
            (candidate) =>
              candidate.manifest.name === name &&
              candidate.manifest.version === identity.version &&
              candidate.source === "user" &&
              candidate.packageRoot?.canonical === identity.path &&
              candidate.loadFailure === undefined,
          );
          recordedPlugins.set(name, { version: identity.version, status: active ? "active" : "inactive" });
          if (!active) return yield* missingPlugin(name);
        }
      }
      const unresolved = yield* requirements.pipe(Effect.provide(refreshed));
      if (unresolved[0] !== undefined) return yield* missingPlugin(unresolved[0]);
    }
    const ordinary = initialPlan ?? (yield* plan.pipe(Effect.provide(refreshed)));
    const plugin = bundledPlugin
      ? yield* planPluginFiles(root.scopes, ordinary.outputs, undefined, verifyOutput).pipe(
          Effect.provide(refreshed),
        )
      : undefined;
    const { steps } = ordinary;
    const messages =
      plugin === undefined
        ? ordinary.messages
        : [
            ...ordinary.messages,
            dryRun
              ? "After the authored files, Lando will materialize its bundled SDK, compiler and types offline in node_modules/ (ignored by Git); dependency files are not listed."
              : "After the authored files, Lando materialized its bundled SDK, compiler and types offline in node_modules/ (ignored by Git).",
          ];
    const outputs = plugin?.outputs ?? ordinary.outputs;
    publicationStarted = !dryRun;
    const backups = yield* Effect.gen(function* () {
      if (dryRun) return [];
      if (!withExportCheckpoint)
        return plugin === undefined
          ? yield* publish(destination, outputs)
          : yield* publishPluginFiles(destination, plugin);

      const files = approvedPaths(flags["approve-export-file"]);
      const directories = approvedPaths(flags["approve-export-empty-directory"]);
      const approved = new Set([...files, ...directories]);
      if (
        outputs.length === 0 ||
        outputs.some(
          ({ action, path, replaced, mode }) =>
            action !== "copy" ||
            replaced ||
            path.includes("/") ||
            approved.has(path) ||
            ((mode ?? 0o644) & 0o004) === 0,
        )
      )
        return yield* templateUsageError(
          operation,
          "Checkpoint-approved creation requires new, publicly readable static root files.",
        );

      const verifyDestination = Effect.gen(function* () {
        const observed = yield* observeDestination(destination);
        if (
          destinationIdentity === undefined ||
          observed.identity === undefined ||
          !sameDestination(destinationIdentity, observed.identity)
        )
          return yield* conflict(destination);
      });
      return yield* withTemplateRunJournal(destination, (journal) =>
        Effect.gen(function* () {
          yield* verifyDestination;
          const batches = yield* templateBatches();
          if ((yield* batches.readJournal(destination)) !== null) return yield* conflict(destination);
          return yield* journal.runWithExportCheckpoint(
            files,
            directories,
            {
              mode: "add",
              templateDigest: sha256Hex(JSON.stringify(identity)),
              planDigest: sha256Hex(JSON.stringify(outputs.map(({ path, mode }) => [path, mode]))),
              answerDigest: sha256Hex("[]"),
            },
            verifyDestination.pipe(
              Effect.andThen(publishInPlace(templateBatchRequest(destination, outputs), true, batches)),
            ),
          );
        }),
      );
    }).pipe(Effect.provide(refreshed));
    return {
      ...identity,
      mode,
      instance,
      destination,
      dryRun,
      ...(ordinary.fragments.length === 0 ? {} : { fragments: ordinary.fragments }),
      valid: true as const,
      answers,
      files: outputs.map(({ path, content, action, replaced }) => ({
        path,
        action,
        digest: sha256Hex(content),
        replaced: replaced ?? false,
      })),
      steps: steps.map(({ id, kind, active }) => ({
        id,
        kind,
        status: !active ? ("skipped" as const) : dryRun ? ("planned" as const) : ("completed" as const),
      })),
      messages,
      backups,
      started: false as const,
    };
  }).pipe(
    Effect.catch((error) => {
      if (recordedPlugins.size === 0) return Effect.fail<unknown>(error);
      const recorded = [...recordedPlugins].map(([name, detail]) => ({ name, ...detail }));
      const tag =
        Predicate.isObject(error) &&
        "_tag" in error &&
        typeof error._tag === "string" &&
        /^[A-Za-z][A-Za-z0-9]{0,79}$/u.test(error._tag)
          ? error._tag
          : undefined;
      const summary = recorded
        .map(({ name, version, status }) => `${name}@${version} (${status})`)
        .join(", ");
      return Effect.fail(
        new TemplatePluginContinuationError({
          message: `${publicationStarted ? "Project publication did not complete." : "The project was not created."} Plugins recorded: ${summary}.`,
          remediation:
            "Inspect plugin diagnostics with lando doctor. Use lando plugin:remove to remove a recorded plugin before installing a repaired package.",
          recordedPlugins: recorded,
          ...(tag === undefined ? {} : { failureCode: tag }),
        }),
      );
    }),
  );
});

function render(result: typeof ResultSchema.Type) {
  const plain = () => {
    const lines =
      "questions" in result
        ? [
            `${result.title} (${result.id} ${result.version})`,
            result.description,
            ...(result.extends
              ? [`Extends ${result.extendsSource ?? "parent"} template: ${result.extends}`]
              : []),
            ...(result.requires?.lando === undefined ? [] : [`Requires Lando: ${result.requires.lando}`]),
            ...(result.landoCompatibility === undefined
              ? []
              : [
                  `Running Lando: ${result.landoCompatibility.runningVersion} (${result.landoCompatibility.satisfied ? "compatible" : "incompatible"})`,
                ]),
            ...result.questions.map(
              (q) => `${q.flag ? `--${q.flag}` : `--answer ${q.address}=…`} (${q.type})  ${q.message}`,
            ),
            ...(result.checks ?? []).map(({ message }) => `Check: ${message}`),
          ]
        : [
            `${result.dryRun ? "Planned" : "Applied"} ${result.id} at ${result.destination}`,
            ...result.files.map((f) => `${f.action}  ${f.path}`),
            ...result.messages,
          ];
    return lines.map((line) => escapeDiagnosticText(line)).join("\n");
  };
  if ("questions" in result) {
    const kv = [
      ...(result.extends ? [{ label: "extends", value: escapeDiagnosticText(result.extends) }] : []),
      ...(result.requires?.lando === undefined
        ? []
        : [{ label: "requires", value: escapeDiagnosticText(`Lando ${result.requires.lando}`) }]),
      ...(result.landoCompatibility === undefined
        ? []
        : [
            {
              label: "running Lando",
              value: escapeDiagnosticText(
                `${result.landoCompatibility.runningVersion} (${result.landoCompatibility.satisfied ? "compatible" : "incompatible"})`,
              ),
              tone: result.landoCompatibility.satisfied ? ("ok" as const) : ("error" as const),
            },
          ]),
    ];
    const sections = [
      ...(result.questions.length === 0
        ? []
        : [
            uiSection("questions", [
              uiTable(
                ["INPUT", "TYPE", "PROMPT"],
                result.questions.map((q) => [
                  escapeDiagnosticText(q.flag ? `--${q.flag}` : `--answer ${q.address}=…`),
                  escapeDiagnosticText(q.type),
                  escapeDiagnosticText(q.message),
                ]),
              ),
            ]),
          ]),
      ...(result.checks === undefined || result.checks.length === 0
        ? []
        : [
            uiSection("checks", [
              uiList(
                result.checks.map(({ message }) => escapeDiagnosticText(message)),
                { style: "bullet" },
              ),
            ]),
          ]),
    ];
    return uiDocumentResult(
      uiDocument({
        title: escapeDiagnosticText(result.title),
        tone: result.landoCompatibility?.satisfied === false ? "error" : "info",
        subtitle: escapeDiagnosticText(`${result.id} ${result.version} · ${result.description}`),
        ...(kv.length === 0 ? {} : { blocks: [uiKv(kv)] }),
        ...(sections.length === 0 ? {} : { sections }),
        footer: `${result.questions.length} ${result.questions.length === 1 ? "question" : "questions"}`,
      }),
      plain,
    );
  }
  return uiDocumentResult(
    uiDocument({
      title: `${result.dryRun ? "Planned" : "Applied"} ${escapeDiagnosticText(result.id)}`,
      tone: result.dryRun ? "info" : "ok",
      subtitle: escapeDiagnosticText(result.destination),
      ...(result.dryRun
        ? {
            blocks: [
              uiCallout("Dry run — no files were written.", {
                tone: "warn",
                title: "Preview",
              }),
            ],
          }
        : {}),
      sections: [
        uiSection("files", [
          uiDiff(
            result.files.map((f) => ({
              kind: f.replaced ? ("change" as const) : ("add" as const),
              path: escapeDiagnosticText(f.path),
              after: escapeDiagnosticText(f.action),
            })),
            { empty: "(none)" },
          ),
        ]),
        ...(result.messages.length === 0
          ? []
          : [
              uiSection("notes", [
                uiList(
                  result.messages.map((message) => escapeDiagnosticText(message)),
                  { style: "bullet" },
                ),
              ]),
            ]),
      ],
      footer: `${result.files.length} ${result.files.length === 1 ? "file" : "files"}`,
    }),
    plain,
  );
}
const routeTemplate = Effect.fnUntraced(function* (
  input: unknown,
  operation: "create" | "describe" | "validate",
) {
  const options = request(input);
  const { flags, tokens, nativePrompt } = options;
  if (flags.add === true) return yield* targetError();
  const picking = options.ref === undefined;
  if (
    options.ref === "" ||
    (picking &&
      (operation !== "create" || !nativePrompt || flags.yes === true || flags["no-interactive"] === true))
  )
    return yield* missingTemplate();
  const indexUrl = stringFlag(flags, "index-url");
  const ref = options.ref ?? (yield* pickTemplate(indexUrl));
  const local = parseLocalSourceLocator(ref);
  if (local?.kind === "local") return yield* runTemplate({ ...options, ref }, operation, picking);
  if (local?.kind === "bare") {
    const { findBundledTemplate } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
    if (findBundledTemplate(local.name)) return yield* runTemplate({ ...options, ref }, operation, picking);
  }
  if (flags["checkpoint-for-export"] === true)
    return yield* templateUsageError("create", "Export checkpoints require a standalone local template.");
  return yield* createGitProject({
    locator: ref,
    flags: { ...flags, ...(operation === "describe" ? { describe: true } : {}) },
    tokens,
    picking,
    indexUrl,
    cli: Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli",
    machine: isMachineResultFormat(commandResultFormat(input)),
    ...(operation === "create" ? {} : { readOnly: true as const }),
  });
});

const TemplateDescriptionResult = Schema.Union([Description, CreateResult, GitCreateResult]);
const templateSpec = (
  id: "meta:templates:describe" | "meta:templates:validate",
  operation: "describe" | "validate",
): LandoCommandSpec<typeof TemplateDescriptionResult.Type> => ({
  ...builtInMeta(id),
  resultSchema: TemplateDescriptionResult,
  run: (input) => routeTemplate(input, operation).pipe(Effect.scoped),
  render: (result, _input, ctx) => ("status" in result ? renderGitCreateResult(result, ctx) : render(result)),
});
export const createSpec: LandoCommandSpec<typeof CreateCommandResult.Type> = {
  ...builtInMeta("apps:create"),
  resultSchema: CreateCommandResult,
  run: Effect.fn("CreateCommand.run")(function* (input: unknown) {
    const options = request(input);
    const { flags } = options;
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
          "create",
          "Run a native local create with explicit checkpoint approval.",
        );
      return yield* routeTemplate(input, "create");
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
    return yield* routeTemplate(input, "create");
  }, Effect.scoped),
  render: (result, _input, ctx) => {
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
    return "status" in result ? renderGitCreateResult(result, ctx) : render(result);
  },
};
export const describeSpec = templateSpec("meta:templates:describe", "describe");
export const validateSpec = templateSpec("meta:templates:validate", "validate");
