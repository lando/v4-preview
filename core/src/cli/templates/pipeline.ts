import { basename, join, relative, sep } from "node:path";
import { CORE_VERSION } from "@lando/engine/version";
import { satisfiesRange } from "@lando/landofile/version-constraint";
import {
  type TemplateScopes,
  evaluate,
  incompatibleLandoVersion,
  invalidManifest,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplatePolicyError, TemplateSourceError, TemplateTargetError } from "@lando/sdk/errors";
import type { PromptAnswer, PromptMode, TemplateDescription, TemplatePlanResult } from "@lando/sdk/schema";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { parseGitLocator } from "@lando/source-acquisition/locator";
import type { TemplatePublicationSource, TemplatePublicationStepKind } from "@lando/telemetry/events";
import { Effect, Fiber, Option } from "effect";
import type { AuthoringKitSource } from "../../plugins/authoring-kit";
import { CliInvocation } from "../../runtime/invocation-context";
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
  type DestinationTarget,
  assumeDestination,
  requireMcpDestination,
  resolveAddDestination,
  resolveDestination,
  verifyDestination,
} from "./destination";
import { emptyExistingFileReader } from "./existing-file";
import { type AddProjectContext, resolveAddProjectRoot } from "./existing-project";
import { type LoadedTemplate, TEMPLATE_LANDOFILE, checkOutputPath, publish, publishAdd } from "./files";
import { observeTemplateAcquire, observeTemplatePublication, observeTemplateRun } from "./lifecycle";
import { planFiles } from "./plan";
import { type PlanDigestFile, templatePlanDigest } from "./plan-digest";
import { planPluginFiles, publishPluginFiles } from "./plugin";
import { type TemplateProjectView, templateProjectContext } from "./project";
import {
  type TemplateCommandId,
  checkSecretAnswer,
  describeTemplateQuestions,
  ownedInstances,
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
  readonly location: TemplateLocation;
  readonly template: LoadedTemplate;
  readonly questions: DescribedQuestions;
  readonly landoCompatibility: TemplateDescription["landoCompatibility"] | undefined;
}

const modeTargetError = (mode: "new" | "add", id: string, ref: string) =>
  mode === "new"
    ? new TemplateTargetError({
        message: `Template ${id} only applies to an existing project.`,
        remediation: `Run \`lando create ${ref} --add\` from inside the project you want to change.`,
      })
    : new TemplateTargetError({
        message: `Template ${id} only creates a new project and does not support --add.`,
        remediation:
          "Drop --add to create a new project, or set target: either in template.yml if you author this template.",
      });

const templateRef = (location: TemplateLocation): string => {
  switch (location.kind) {
    case "bundled":
    case "local":
      return location.ref;
    case "index":
      return `index:${location.name}`;
    case "git":
      return location.locator;
    default:
      return location satisfies never;
  }
};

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
  readonly humanOutput?: boolean;
}

// Use only the validated index name. The source URL and subdirectory can contain sensitive data.
const withAcquisitionNotice = Effect.fnUntraced(function* <A, E, R>(
  located: Located,
  humanOutput: boolean,
  acquireSource: Effect.Effect<A, E, R>,
) {
  if (
    !humanOutput ||
    located.caller !== "native-cli" ||
    located.location.kind !== "index" ||
    (yield* CliInvocation).io.isTTY !== true
  )
    return yield* acquireSource;
  const renderer = yield* Effect.serviceOption(Renderer);
  if (Option.isNone(renderer) || renderer.value.id === "json") return yield* acquireSource;
  const { name } = located.location;
  const label = name.length <= 80 ? `index:${name}` : `index:${name.slice(0, 80)}…`;
  const notice = yield* Effect.forkChild(
    Effect.sleep("1 second").pipe(
      Effect.andThen(() => renderer.value.message.info(`Fetching reviewed template ${label}...`)),
      Effect.ignore,
    ),
  );
  return yield* acquireSource.pipe(Effect.ensuring(Fiber.interrupt(notice)));
});

/** Acquire a located template, check the Lando version, and describe its questions for the caller. */
export const acquire = Effect.fnUntraced(function* (
  located: Located,
  { cwd, home, describing, humanOutput = false }: AcquireRequest,
) {
  const template = yield* observeTemplateAcquire(
    located.location.kind,
    withAcquisitionNotice(
      located,
      humanOutput,
      acquireTemplate(located.location, {
        cwd,
        home,
        indexUrl: located.indexUrl,
        caller: located.caller,
      }),
    ),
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
    location: located.location,
    template,
    questions,
    landoCompatibility,
  } satisfies Acquired;
});

export const describe = ({ template, questions, landoCompatibility }: Acquired): TemplateDescription => {
  const { id, version, title, description, target, addTo, values, steps, checks, requires } = template.source;
  const described = {
    status: "described" as const,
    template: { id, version, title, description },
    target,
    ...(addTo === undefined ? {} : { addTo }),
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
  readonly mode: "new" | "add";
  readonly destination: string | undefined;
  readonly name: string | undefined;
  readonly picked: boolean;
  readonly answers: Readonly<Record<string, PromptAnswer>>;
  readonly interaction: TemplatePlanInteraction;
  readonly approval: { readonly yes: boolean; readonly trust: boolean; readonly approve?: string };
  readonly dryRun: boolean;
  readonly pluginAuthoringKit?: AuthoringKitSource;
}

const fileMode = (mode: number | undefined) => (mode ?? 0o644).toString(8).padStart(4, "0");

/** The folder `addTo` names for this run, checked like any other output path. `.` is the project root. */
const addToFolder = Effect.fnUntraced(function* (
  addTo: string,
  name: string,
  projectRoot: string,
  scopes: Pick<TemplateScopes, "project" | "projectHelpers">,
  ref: string,
) {
  const parent = yield* evaluate(addTo, scopes).pipe(
    mapFailures(
      ({ issues }) =>
        new TemplateTargetError({
          message: ["This template could not choose a folder in this project.", issues[0]?.message]
            .filter((part) => part !== undefined)
            .join(" "),
          remediation: `Name the folder yourself: \`lando create ${ref} <folder> --add\`.`,
        }),
    ),
  );
  if (typeof parent !== "string") return yield* invalidManifest("addTo must produce a path.");
  const path = [...parent.split("/").filter((segment) => segment !== "."), name].join("/");
  yield* checkOutputPath(path);
  return join(projectRoot, path);
});

export const plan = Effect.fn("Template.plan")(function* (acquired: Acquired, input: TemplatePlanInput) {
  const { commandId, caller, cwd, sessionCwd, template } = acquired;
  const mode = input.mode;
  const { source } = template;
  const { id, title, description, version, target } = source;
  const capabilities = TEMPLATE_CAPABILITIES[template.kind];
  if (mode === "new" && target === "existing")
    return yield* modeTargetError("new", id, templateRef(acquired.location));
  if (mode === "add" && target === "new")
    return yield* modeTargetError("add", id, templateRef(acquired.location));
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
  const isPluginTemplate = template.kind === "bundled" && id === "plugin";
  if (mode === "add" && isPluginTemplate)
    return yield* modeTargetError("add", id, templateRef(acquired.location));

  // Restricted sources see the destination as spelled, without host or project context.
  const projectScopes = ({ root, identity }: DestinationTarget) =>
    capabilities.scopes === "full"
      ? templateProjectContext(root, identity)
      : Effect.succeed<TemplateProjectView>(() => ({ project: {} }));
  let project: TemplateProjectView;
  let addProject: AddProjectContext | undefined;
  let projectTarget: DestinationTarget;
  let destinationTarget: DestinationTarget;
  if (mode === "add") {
    addProject = yield* resolveAddProjectRoot({ cwd, policy: capabilities.destination, dryRun });
    projectTarget = addProject.projectTarget;
    project = yield* projectScopes(projectTarget);
    const name = input.name ?? id;
    const suggested =
      source.addTo === undefined || input.destination !== undefined
        ? undefined
        : yield* addToFolder(
            source.addTo,
            name,
            projectTarget.root,
            project(...ownedInstances(template, name)),
            templateRef(acquired.location),
          );
    const canAsk =
      input.interaction.mode !== "non-interactive" &&
      !input.interaction.yes &&
      (yield* (yield* InteractionService).isInteractive);
    destinationTarget = yield* resolveAddDestination({
      cwd,
      supplied: input.destination,
      suggested,
      asking: suggested === undefined ? input.picked : input.name === undefined && canAsk,
      projectTarget,
    });
  } else {
    projectTarget =
      acquired.operation === "validate" && input.destination === undefined
        ? yield* assumeDestination(cwd, input.name ?? id, capabilities.destination)
        : yield* resolveDestination(cwd, input.destination ?? input.name, {
            fallback: id,
            picking: input.picked,
            policy: capabilities.destination,
          });
    destinationTarget = projectTarget;
    project = yield* projectScopes(projectTarget);
  }

  const projectRoot = projectTarget.root;
  const destination = destinationTarget.root;
  const outputPrefix =
    mode === "add" && destination !== projectRoot
      ? relative(projectRoot, destination).split(sep).join("/")
      : undefined;
  const instance = input.name ?? (mode === "add" && destination === projectRoot ? id : basename(destination));
  if (!instance || /[\r\n]/u.test(instance))
    return yield* Effect.fail(
      new TemplateTargetError({
        message: "The destination does not provide a valid project name.",
        remediation: "Choose a destination with a single-line name or pass --name.",
      }),
    );
  const appName = mode === "add" ? basename(projectRoot) : instance;
  const scopePath = capabilities.scopes === "full" ? destination : destinationTarget.requested;
  const { root, children, answers } = yield* resolveTemplatePrompts(
    template,
    {
      template: { id, version },
      mode,
      instance,
      destination: { path: scopePath, name: basename(scopePath) },
      host: { os: process.platform, arch: process.arch },
      ...project(...ownedInstances(template, instance)),
    },
    {
      explicit: input.answers,
      mode: input.interaction.mode,
      yes: input.interaction.yes,
      preview: dryRun,
      ...(input.interaction.editorCwd === undefined ? {} : { editorCwd: input.interaction.editorCwd }),
    },
    {
      ...(outputPrefix === undefined ? {} : { rootOutputPrefix: outputPrefix }),
      skipRecipeQuestions: (addProject?.layers.length ?? 0) > 0,
      project,
    },
  );
  const ordinary = yield* planFiles(root, children, {
    projectRoot,
    appName,
    existingFiles: addProject?.trackedFiles.read ?? emptyExistingFileReader,
    existingLayers: addProject?.layers ?? [],
    ...(addProject === undefined ? {} : { loadedConfigPaths: addProject.loadedConfigPaths }),
    preview: dryRun,
  });
  const pluginPlan = isPluginTemplate
    ? yield* planPluginFiles(root.scopes, ordinary.outputs, input.pluginAuthoringKit)
    : undefined;
  const { steps, fragments } = ordinary;
  const messages = (applied: boolean): readonly string[] =>
    pluginPlan === undefined
      ? ordinary.messages
      : [
          ...ordinary.messages,
          applied
            ? "After the authored files, Lando materialized its bundled SDK, compiler and types offline in node_modules/ (ignored by Git)."
            : "After the authored files, Lando will materialize its bundled SDK, compiler and types offline in node_modules/ (ignored by Git); dependency files are not listed.",
        ];
  const outputs = pluginPlan?.outputs ?? ordinary.outputs;
  const missing = yield* missingTemplatePlugins([root, ...children.values()]);
  const [firstMissing] = missing;
  if (dryRun && firstMissing !== undefined) return yield* missingPlugin(firstMissing);
  const nothingToWrite = mode === "add" && outputs.length === 0;
  const planRequirement = yield* consentRequirement(
    template,
    {
      canonicalDestination: destination,
      mode,
      occupancy:
        destinationTarget.occupancy === "occupied" || projectTarget.occupancy === "occupied"
          ? "populated"
          : "missing-or-empty",
      ...(outputPrefix === undefined ? {} : { outputPrefix }),
    },
    {
      ...ordinary,
      outputs: ordinary.plannedOutputs,
      children,
    },
  );
  const requirement: ConsentRequirement = nothingToWrite ? { kind: "exempt" } : planRequirement;
  const approval = nothingToWrite
    ? { requirement: "exempt" as const, trustReasons: [], items: [] }
    : approvalSummary(template, requirement.kind === "required" ? requirement.scope : undefined);
  const landofile = outputs.find(({ path }) => path === TEMPLATE_LANDOFILE);
  const landoRoot = fragments[0]?.root ?? (landofile?.landoOrigin === undefined ? undefined : landofile.path);
  const landoApp =
    mode === "new"
      ? (root.scopes?.instance ?? instance)
      : addProject !== undefined && addProject.layers.length === 0
        ? appName
        : addProject?.existingAppName;
  const planResult = {
    template: { id, version, title, description },
    source: templateProvenance(template),
    mode,
    project: projectRoot,
    destination,
    instance,
    answers,
    files: outputs.map(
      ({ path, content, action, replaced, secret, expectedBeforeDigest, mode: fileModeBits }) => {
        const entry = {
          path,
          action,
          mode: fileMode(fileModeBits),
          replaced: replaced ?? false,
          existed: expectedBeforeDigest !== undefined,
        };
        return secret
          ? { ...entry, secret }
          : { ...entry, digest: sha256Hex(content), byteLength: content.byteLength };
      },
    ),
    unchanged: ordinary.unchanged,
    ...(landoRoot === undefined
      ? {}
      : {
          lando: {
            ...(landoApp === undefined ? {} : { app: landoApp }),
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
    files: planResult.files.map((file, index) => {
      const added = outputs[index]?.added;
      return added === undefined || "secret" in file ? file : { ...file, added };
    }),
    messages: messages(false),
    steps: stepStatus("planned" as const),
    approval: plannedApproval,
  };
  const publishAll = Effect.gen(function* () {
    if (addProject !== undefined) {
      const writtenPaths = new Set(outputs.map(({ path }) => path));
      const readConditions = addProject.trackedFiles.readConditions(writtenPaths);
      const verifyTarget =
        destinationTarget === projectTarget
          ? verifyDestination(projectTarget)
          : verifyDestination(projectTarget).pipe(Effect.andThen(verifyDestination(destinationTarget)));
      yield* publishAdd(projectRoot, outputs, verifyTarget, readConditions);
    } else {
      const options = { verifyDestination: verifyDestination(destinationTarget) };
      yield* pluginPlan === undefined
        ? publish(destination, outputs, options)
        : publishPluginFiles(destination, pluginPlan, options);
    }
    return [
      ...(ordinary.hasFileOutputs ? (["files"] as const) : []),
      ...(outputs.some(({ landoOrigin, path }) => landoOrigin !== undefined || path === TEMPLATE_LANDOFILE)
        ? (["lando"] as const)
        : []),
    ] satisfies readonly TemplatePublicationStepKind[];
  });
  const apply = Effect.gen(function* () {
    if (
      caller === "mcp" &&
      (isPluginTemplate ||
        source.lando !== undefined ||
        steps.some((step) => step.active && step.kind !== "files" && step.kind !== "message"))
    )
      return yield* new TemplatePolicyError({
        message: "MCP template apply supports only files-only templates with no Lando part.",
        remediation:
          "Run `lando create` from the native CLI to apply this template, or choose a files-only template without a Lando part.",
      });
    const consent = nothingToWrite
      ? ("exempt" as const)
      : yield* authorize(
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
    const publication =
      caller !== "embedded"
        ? observeTemplatePublication(publicationSource(template, id), publishAll)
        : publishAll;
    yield* observeTemplateRun(acquired.location.kind, publication);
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
