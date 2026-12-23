import { basename } from "node:path";
import { assertNoTemplateRun, withTemplateRunJournal } from "@lando/engine/template-run/journal";
import { CORE_VERSION } from "@lando/engine/version";
import { satisfiesRange } from "@lando/landofile/version-constraint";
import { incompatibleLandoVersion } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplatePolicyError, TemplateSourceError, TemplateTargetError } from "@lando/sdk/errors";
import type { PromptAnswer, PromptMode, TemplateDescription, TemplatePlanResult } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import type { TemplatePublicationSource, TemplatePublicationStepKind } from "@lando/telemetry/events";
import { Effect, Option } from "effect";
import type { AuthoringKitSource } from "../../plugins/authoring-kit";
import { PluginGraphRefresh } from "../plugin-graph-refresh";
import { TEMPLATE_CAPABILITIES, type TemplateCaller } from "./capabilities";
import {
  type ConsentRequirement,
  approvalSummary,
  authorize,
  consentRequired,
  consentRequirement,
} from "./consent";
import { unadmitted } from "./consent-evidence";
import {
  type OccupiedDestinationPolicy,
  requireMcpDestination,
  resolveDestination,
  verifyDestination,
} from "./destination";
import {
  type LoadedTemplate,
  checkOutputPath,
  conflict,
  observeDestination,
  publish,
  publishInPlace,
  sameDestination,
  templateBatchRequest,
  templateBatches,
} from "./files";
import { TEMPLATE_LANDOFILE } from "./lando-part";
import { observeTemplateAcquire, observeTemplatePublication } from "./lifecycle";
import { planFiles } from "./plan";
import { type PlanDigestFile, templatePlanDigest } from "./plan-digest";
import { planPluginFiles, publishPluginFiles } from "./plugin";
import { templateProjectContext } from "./project";
import {
  type TemplateCommandId,
  checkSecretAnswer,
  describeTemplateQuestions,
  resolveTemplatePrompts,
  templateUsageError,
} from "./questions";
import { installTemplatePlugins, missingPlugin, missingTemplatePlugins } from "./requirements";
import { type TemplateLocation, acquireTemplate, locateTemplate, templateProvenance } from "./source";

export type TemplateOperation = "create" | "describe" | "validate";

const locatedBrand: unique symbol = Symbol("TemplatePipeline.Located");
const acquiredBrand: unique symbol = Symbol("TemplatePipeline.Acquired");

interface Located {
  readonly [locatedBrand]: true;
  readonly location: TemplateLocation;
  readonly operation: TemplateOperation;
  readonly commandId: TemplateCommandId;
  readonly caller: TemplateCaller;
  readonly indexUrl: string | undefined;
  readonly sessionCwd: string | undefined;
}

type DescribedQuestions = Effect.Success<ReturnType<typeof describeTemplateQuestions>>;

interface Acquired {
  readonly [acquiredBrand]: true;
  readonly operation: TemplateOperation;
  readonly commandId: TemplateCommandId;
  readonly caller: TemplateCaller;
  readonly cwd: string;
  readonly sessionCwd: string | undefined;
  readonly template: LoadedTemplate;
  readonly questions: DescribedQuestions;
  readonly landoCompatibility: TemplateDescription["landoCompatibility"] | undefined;
}

export const templateTargetError = () =>
  new TemplateTargetError({
    message: "The template does not support this mode or destination.",
    remediation:
      "Use a new-project template and a missing or empty destination. This command does not support --add.",
  });

const publicationSource = (template: LoadedTemplate, id: string): TemplatePublicationSource => {
  switch (template.kind) {
    case "bundled":
      return { sourceKind: "bundled", templateId: id };
    case "local":
      return { sourceKind: "local" };
    case "remote":
      return { sourceKind: template.provenance.kind };
    default:
      return template satisfies never;
  }
};

const mcpSourceError = (message: string) =>
  new TemplateSourceError({
    kind: "invalid-locator",
    message,
    remediation: "Use a template ID from meta:templates:list or a credential-free HTTPS Git locator.",
  });

const isMcpGitLocator = (locator: string): boolean => {
  const parsed = parseGitLocator(locator);
  if (parsed === undefined) return true;
  return (
    /^https:\/\//iu.test(parsed.url) ||
    /^(?:ssh|git\+ssh|ssh\+git):\/\//iu.test(parsed.url) ||
    /^[\w.~][\w.~-]*@(?:\[[^\]]+\]|[^:/@]+):/u.test(parsed.url)
  );
};

interface LocateRequest {
  readonly operation: TemplateOperation;
  readonly commandId: TemplateCommandId;
  readonly caller: TemplateCaller;
  readonly ref: string;
  readonly indexUrl?: string | undefined;
  readonly sessionCwd?: string | undefined;
  readonly exportCheckpoint: boolean;
}

export const locate = Effect.fnUntraced(function* (request: LocateRequest) {
  const location = yield* locateTemplate(request.ref, request.indexUrl);
  if (request.caller === "mcp") {
    if (location.kind === "local")
      return yield* mcpSourceError("Local template paths are not available through MCP.");
    if (location.kind === "git" && !isMcpGitLocator(location.locator))
      return yield* mcpSourceError(
        "MCP template acquisition accepts only template IDs from meta:templates:list and HTTPS Git locators.",
      );
  }
  const remote = location.kind === "git" || location.kind === "index";
  if (remote && request.operation === "create" && request.caller === "embedded")
    return yield* consentRequired("caller-not-authorized", [], request.caller);
  if (remote && request.exportCheckpoint)
    return yield* templateUsageError(
      request.commandId,
      "Export checkpoints require a standalone local template.",
    );
  return {
    [locatedBrand]: true as const,
    location,
    operation: request.operation,
    commandId: request.commandId,
    caller: request.caller,
    indexUrl: request.indexUrl,
    sessionCwd: request.sessionCwd,
  } satisfies Located;
});

interface AcquireRequest {
  readonly cwd: string;
  readonly home: string;
  readonly describing: boolean;
}

/** Acquire a located template, check the Lando version, and describe its questions for the caller. */
export const acquire = Effect.fnUntraced(function* (
  located: Located,
  { cwd, home, describing }: AcquireRequest,
) {
  const template = yield* observeTemplateAcquire(
    located.location.kind,
    acquireTemplate(located.location, {
      cwd,
      home,
      indexUrl: located.indexUrl,
      caller: located.caller,
    }),
  );
  const { requires } = template.source;
  const landoCompatibility =
    requires?.lando === undefined
      ? undefined
      : { runningVersion: CORE_VERSION, satisfied: satisfiesRange(CORE_VERSION, requires.lando) };
  if (!describing && requires?.lando !== undefined && landoCompatibility?.satisfied === false)
    return yield* incompatibleLandoVersion(requires.lando, CORE_VERSION);
  const questions = yield* describeTemplateQuestions(template);
  return {
    [acquiredBrand]: true as const,
    operation: located.operation,
    commandId: located.commandId,
    caller: located.caller,
    cwd,
    sessionCwd: located.sessionCwd,
    template,
    questions,
    landoCompatibility,
  } satisfies Acquired;
});

export const describe = ({ template, questions, landoCompatibility }: Acquired): TemplateDescription => {
  const { id, version, title, description, target, values, steps, checks, requires } = template.source;
  const described = {
    status: "described" as const,
    template: { id, version, title, description },
    target,
    ...(template.kind === "local" && template.parent
      ? { extends: { id: template.parent.source.id, source: template.parent.kind } }
      : {}),
    questions: questions.questions,
    values,
    steps,
    approval: approvalSummary(template, undefined),
    ...(checks === undefined ? {} : { checks }),
    ...(requires === undefined ? {} : { requires }),
    ...(landoCompatibility === undefined ? {} : { landoCompatibility }),
  };
  switch (template.kind) {
    case "local":
    case "bundled":
      return { ...described, source: { kind: template.kind } };
    case "remote":
      return {
        ...described,
        source: template.provenance,
        files: template.files.map(({ path, rendered }) => ({
          path,
          action: rendered ? ("render" as const) : ("copy" as const),
        })),
      };
    default:
      return template satisfies never;
  }
};

interface TemplatePlanInteraction {
  readonly noPrompt: boolean;
  readonly mode: PromptMode;
  readonly yes: boolean;
  readonly editorCwd?: string;
}

export interface TemplatePlanInput {
  readonly destination: string | undefined;
  readonly name: string | undefined;
  readonly picked: boolean;
  readonly answers: Readonly<Record<string, PromptAnswer>>;
  readonly interaction: TemplatePlanInteraction;
  readonly approval: { readonly yes: boolean; readonly trust: boolean; readonly approve?: string };
  readonly dryRun: boolean;
  readonly exportCheckpoint?: { readonly files: readonly string[]; readonly directories: readonly string[] };
  readonly pluginAuthoringKit?: AuthoringKitSource;
}

type PluginPlan = Effect.Success<ReturnType<typeof planPluginFiles>>;

type PublicationIntent =
  | { readonly kind: "files" }
  | { readonly kind: "plugin-authoring-kit" }
  | {
      readonly kind: "export-checkpoint";
      readonly files: readonly string[];
      readonly directories: readonly string[];
    };

type PublicationPlan =
  | { readonly kind: "files" }
  | { readonly kind: "plugin-authoring-kit"; readonly plan: PluginPlan }
  | {
      readonly kind: "export-checkpoint";
      readonly files: readonly string[];
      readonly directories: readonly string[];
    };

const fileMode = (mode: number | undefined) => (mode ?? 0o644).toString(8).padStart(4, "0");

const occupiedPolicy = (intent: PublicationIntent, dryRun: boolean): OccupiedDestinationPolicy => {
  switch (intent.kind) {
    case "export-checkpoint":
      return "export-checkpoint";
    case "plugin-authoring-kit":
      return dryRun ? "refuse" : "resume-bundled-plugin";
    case "files":
      return "refuse";
    default:
      return intent satisfies never;
  }
};

export const plan = Effect.fn("Template.plan")(function* (acquired: Acquired, input: TemplatePlanInput) {
  const { operation, commandId, caller, cwd, sessionCwd, template } = acquired;
  const mode = "new" as const;
  const { source } = template;
  const { id, title, description, version, target, values } = source;
  const capabilities = TEMPLATE_CAPABILITIES[template.kind];
  if (target === "existing") return yield* templateTargetError();
  if (caller === "mcp") yield* requireMcpDestination(input.destination, cwd, sessionCwd);
  const { questions, mapped } = acquired.questions;
  for (const [answer, value] of Object.entries(input.answers)) {
    const step = mapped.get(answer);
    if (step !== undefined)
      return yield* templateUsageError(
        commandId,
        `Question ${answer} is mapped by template step ${step} and cannot be overridden.`,
        `Supply the parent questions used by the mapping, or change the answers mapping on step ${step}.`,
      );
    const question = questions.find(({ address }) => address === answer);
    if (question === undefined) return yield* templateUsageError(commandId, `Unknown question ${answer}.`);
    // Refuse a literal secret before any prompt or destination work.
    if (question.type === "secret") yield* checkSecretAnswer(answer, value);
  }
  const dryRun = input.dryRun;
  const publicationIntent: PublicationIntent =
    input.exportCheckpoint !== undefined
      ? {
          kind: "export-checkpoint",
          files: input.exportCheckpoint.files,
          directories: input.exportCheckpoint.directories,
        }
      : template.kind === "bundled" && id === "plugin"
        ? { kind: "plugin-authoring-kit" }
        : { kind: "files" };
  if (
    publicationIntent.kind === "export-checkpoint" &&
    (template.kind !== "local" ||
      template.parent !== undefined ||
      questions.length > 0 ||
      source.lando !== undefined ||
      Object.keys(values ?? {}).length > 0)
  )
    return yield* templateUsageError(
      commandId,
      "Export checkpoints require a standalone local template with static files and no answers.",
    );
  if (publicationIntent.kind === "export-checkpoint" && input.destination === undefined)
    return yield* templateUsageError(
      commandId,
      "Export checkpoint approval requires an existing destination.",
      "Name the existing project directory, for example . for the working directory.",
    );
  const { target: destinationTarget, recovering } = yield* resolveDestination(
    cwd,
    input.destination ?? input.name,
    {
      fallback: id,
      picking: input.picked,
      policy: capabilities.destination,
      onOccupied: occupiedPolicy(publicationIntent, dryRun),
    },
  );
  const destination = destinationTarget.root;
  const destinationIdentity = destinationTarget.identity;
  const instance = input.name ?? basename(destination);
  if (!instance || /[\r\n]/u.test(instance))
    return yield* Effect.fail(
      new TemplateTargetError({
        message: "The destination does not provide a valid project name.",
        remediation: "Choose a destination with a single-line name or pass --name.",
      }),
    );
  yield* assertNoTemplateRun(destination);
  if (publicationIntent.kind === "export-checkpoint" && destinationIdentity === undefined)
    return yield* templateUsageError(
      commandId,
      "Export checkpoint approval requires an existing destination.",
    );
  // Restricted sources see the destination as spelled, without host or project context.
  const scopePath = capabilities.scopes === "full" ? destination : destinationTarget.requested;
  const project =
    capabilities.scopes === "full"
      ? yield* templateProjectContext(destination, destinationIdentity)
      : { project: {} };
  const { root, children, answers } = yield* resolveTemplatePrompts(
    template,
    {
      template: { id, version },
      mode,
      instance,
      destination: { path: scopePath, name: basename(scopePath) },
      host: { os: process.platform, arch: process.arch },
      ...project,
    },
    {
      explicit: input.answers,
      mode: input.interaction.mode,
      yes: input.interaction.yes,
      preview: dryRun,
      ...(input.interaction.editorCwd === undefined ? {} : { editorCwd: input.interaction.editorCwd }),
    },
  );
  const verifyOutput = recovering ? checkOutputPath : undefined;
  const ordinary = yield* planFiles(root, children, verifyOutput);
  const publication: PublicationPlan =
    publicationIntent.kind === "plugin-authoring-kit"
      ? {
          kind: "plugin-authoring-kit",
          plan: yield* planPluginFiles(root.scopes, ordinary.outputs, input.pluginAuthoringKit, verifyOutput),
        }
      : publicationIntent;
  const { steps, fragments } = ordinary;
  const messages = (applied: boolean): readonly string[] => {
    switch (publication.kind) {
      case "plugin-authoring-kit":
        return [
          ...ordinary.messages,
          applied
            ? "After the authored files, Lando materialized its bundled SDK, compiler and types offline in node_modules/ (ignored by Git)."
            : "After the authored files, Lando will materialize its bundled SDK, compiler and types offline in node_modules/ (ignored by Git); dependency files are not listed.",
        ];
      case "files":
      case "export-checkpoint":
        return ordinary.messages;
      default:
        return publication satisfies never;
    }
  };
  const outputs = publication.kind === "plugin-authoring-kit" ? publication.plan.outputs : ordinary.outputs;
  const missing = yield* missingTemplatePlugins(
    [root, ...children.values()],
    operation === "validate" || !dryRun,
  );
  if (publication.kind === "export-checkpoint") {
    const approved = new Set([...publication.files, ...publication.directories]);
    if (
      !dryRun &&
      (outputs.length === 0 ||
        outputs.some(
          ({ action, path, replaced, mode }) =>
            action !== "copy" ||
            replaced ||
            path.includes("/") ||
            approved.has(path) ||
            ((mode ?? 0o644) & 0o004) === 0,
        ))
    )
      return yield* templateUsageError(
        commandId,
        "Checkpoint-approved creation requires new, publicly readable static root files.",
      );
  }
  const [firstMissing] = missing;
  if (dryRun && firstMissing !== undefined) return yield* missingPlugin(firstMissing);
  const requirement: ConsentRequirement = yield* consentRequirement(template, destination, {
    ...ordinary,
    children,
  });
  const approval = approvalSummary(template, requirement.kind === "required" ? requirement.scope : undefined);
  const landofile = outputs.find(({ path }) => path === TEMPLATE_LANDOFILE);
  const landoRoot = fragments[0]?.root ?? (landofile?.landoOrigin === undefined ? undefined : landofile.path);
  const planResult = {
    template: { id, version, title, description },
    source: templateProvenance(template),
    mode,
    destination,
    instance,
    answers,
    files: outputs.map(({ path, content, action, replaced, secret, mode: fileModeBits }) => {
      const entry = { path, action, mode: fileMode(fileModeBits), replaced: replaced ?? false };
      return secret
        ? { ...entry, secret }
        : { ...entry, digest: sha256Hex(content), byteLength: content.byteLength };
    }),
    ...(landoRoot === undefined
      ? {}
      : {
          lando: {
            app: root.scopes?.instance ?? instance,
            root: landoRoot,
            fragments: fragments.map(({ path, included }) => ({ path, included })),
          },
        }),
  };
  let planDigest: string | undefined;
  if (template.kind === "remote" && requirement.kind === "required" && approval.requirement === "consent") {
    const files: PlanDigestFile[] = [];
    for (const file of planResult.files) {
      if (!("digest" in file)) return yield* unadmitted();
      files.push(file);
    }
    planDigest = templatePlanDigest({
      provenance: template.provenance.kind,
      source: requirement.scope.source,
      target: requirement.scope.target,
      actions: requirement.scope.actions,
      files,
    });
  }
  const stepStatus = <S extends string>(active: S) =>
    steps.map(({ id: stepId, kind, active: isActive }) => ({
      id: stepId,
      kind,
      status: isActive ? active : ("skipped" as const),
    }));
  const plannedApproval: TemplatePlanResult["approval"] =
    approval.requirement === "consent"
      ? {
          ...approval,
          requirement: "consent",
          ...(planDigest === undefined ? {} : { planDigest }),
        }
      : { ...approval, requirement: approval.requirement };
  const planned: TemplatePlanResult = {
    status: "planned",
    ...planResult,
    messages: messages(false),
    steps: stepStatus("planned" as const),
    approval: plannedApproval,
  };
  const publishAll = Effect.gen(function* () {
    switch (publication.kind) {
      case "files":
        yield* publish(destination, outputs, verifyDestination(destinationTarget));
        return [
          ...(ordinary.hasFileOutputs ? (["files"] as const) : []),
          ...(outputs.some(({ landoOrigin }) => landoOrigin !== undefined) ? (["lando"] as const) : []),
        ] satisfies readonly TemplatePublicationStepKind[];
      case "plugin-authoring-kit": {
        const { recovered } = yield* publishPluginFiles(destination, publication.plan);
        return recovered ? ([] as const) : (["files"] as const);
      }
      case "export-checkpoint": {
        const verifyDestinationTarget = Effect.gen(function* () {
          const observed = yield* observeDestination(destination);
          if (
            destinationIdentity === undefined ||
            observed.identity === undefined ||
            !sameDestination(destinationIdentity, observed.identity)
          )
            return yield* conflict(destination);
        });
        yield* withTemplateRunJournal(destination, (journal) =>
          Effect.gen(function* () {
            yield* verifyDestinationTarget;
            const batches = yield* templateBatches();
            if ((yield* batches.readJournal(destination)) !== null) return yield* conflict(destination);
            return yield* journal.runWithExportCheckpoint(
              publication.files,
              publication.directories,
              {
                mode: "add",
                templateDigest: sha256Hex(JSON.stringify({ id, version, source: template.kind })),
                planDigest: sha256Hex(JSON.stringify(outputs.map(({ path, mode }) => [path, mode]))),
                answerDigest: sha256Hex("[]"),
              },
              verifyDestinationTarget.pipe(
                Effect.andThen(publishInPlace(templateBatchRequest(destination, outputs), true, batches)),
              ),
            );
          }),
        );
        return ["files"] as const;
      }
      default:
        return publication satisfies never;
    }
  });
  const apply = Effect.gen(function* () {
    if (
      caller === "mcp" &&
      (publication.kind !== "files" ||
        source.lando !== undefined ||
        steps.some((step) => step.active && step.kind !== "files" && step.kind !== "message"))
    )
      return yield* new TemplatePolicyError({
        message: "MCP template apply supports only files-only templates with no Lando part.",
        remediation:
          "Run `lando create` from the native CLI to apply this template, or choose a files-only template without a Lando part.",
      });
    const consent = yield* authorize(
      requirement,
      {
        yes: input.approval.yes,
        trust: input.approval.trust,
        noPrompt: input.interaction.noPrompt,
        caller,
        ...(input.approval.approve === undefined ? {} : { approve: input.approval.approve }),
        ...(planDigest === undefined ? {} : { planDigest }),
      },
      {
        template: { id, version, title },
        files: outputs.map(({ path, action }) => ({ path, action })),
      },
    );
    const installedPlugins = yield* Effect.gen(function* () {
      const [first] = missing;
      if (first === undefined) return [];
      const refresh = yield* Effect.serviceOption(PluginGraphRefresh);
      if (
        publication.kind === "export-checkpoint" ||
        dryRun ||
        caller !== "native-cli" ||
        input.interaction.noPrompt ||
        input.approval.yes ||
        input.approval.trust ||
        Option.isNone(refresh) ||
        !(yield* (yield* InteractionService).isInteractive)
      )
        return yield* missingPlugin(first);
      return yield* installTemplatePlugins(missing, refresh.value);
    });
    yield* caller !== "embedded"
      ? observeTemplatePublication(publicationSource(template, id), publishAll)
      : publishAll;
    return {
      status: "created" as const,
      ...planResult,
      messages: [
        ...installedPlugins.map(
          ({ name, version }) => `Installed plugin ${name}@${version}, which this template requires.`,
        ),
        ...messages(true),
      ],
      steps: stepStatus("completed" as const),
      consent,
      started: false as const,
    };
  });
  return { planned, dryRun, apply };
});
