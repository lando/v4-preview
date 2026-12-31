import { compileInspectedAppCommands, scriptLoadError } from "@lando/engine/cache/command-compiler";
import { readCommandAppIdentity, writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { fingerprintsFromInspection } from "@lando/engine/cache/command-script-freshness";
import {
  effectiveCommandAliasPolicy,
  globalCommandAliasPolicy,
} from "@lando/engine/commands/global-alias-policy";
import { loadUserLandofile } from "@lando/engine/landofile/app-resolution";
import { makeSubscriberRegistrationClosure } from "@lando/engine/lifecycle/subscriber-index";
import { publishHostShellWarnings } from "@lando/engine/operations/host-shell-warnings";
import { plannedServiceArtifact } from "@lando/engine/operations/planned-service-artifact";
import { resolveCommandMetadata } from "@lando/engine/planner/command-metadata";
import {
  toolingSourceResolverForResolution,
  toolingTaskSetForPlan,
} from "@lando/engine/planner/effective-tooling";
import { readEventCommandInputs } from "@lando/engine/planner/event-command-inputs";
import { projectFileSnapshotFor } from "@lando/engine/planner/project-file-snapshot";
import { eventTargetWarnings } from "@lando/engine/planner/target-issues";
import { toolingNameShadowWarnings } from "@lando/engine/planner/tooling-name-shadows";
import { wildcardRouteTieWarnings } from "@lando/engine/planner/wildcard-route-ties";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { registerPlanRedaction } from "@lando/engine/services/plan-redaction";
import {
  type BunShellScriptDiscoveryError,
  type BunShellScriptInspection,
  inspectBunShellScripts,
} from "@lando/landofile/bun-sh-discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { provenanceOf } from "@lando/landofile/provenance";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { AppPlanResolutionError } from "@lando/sdk/app";
import type {
  CacheError,
  CommandAliasConflictError,
  CommandAliasTargetError,
  EventError,
  LandoCommandError,
  PluginManifestError,
  SubscriberLevelMismatchError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import { type LandoCommandWarning, ValidationIssue } from "@lando/sdk/schema";
import {
  type AppPlanPurpose,
  AppPlanner,
  LandofileService,
  PluginRegistry,
  type ProviderError,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { type UiDocument, uiDocument, uiRows, uiSection } from "@lando/sdk/ui";
import { Effect, Option, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { BUILT_IN_COMMAND_IDS } from "../built-in-command-meta";
import { commandAliasRegistrationError } from "../command-alias-policy";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { isToolingDiagnostic } from "../tooling-unavailable";

export interface AppCacheRefreshOptions {
  /**
   * `live` for commands that use the provider next. `declared-first` plans from the offline
   * declaration, a conservative lower bound, and asks the provider only when that refuses.
   */
  readonly capabilities: "live" | "declared-first";
  /**
   * Automatic command-index rebuilds use `existing`; explicit refresh uses `create` to report
   * what a subsequent start would refuse.
   */
  readonly purpose: AppPlanPurpose;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly cacheRoot?: string;
}

const PlannedServiceArtifactSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ref"),
    ref: Schema.String.annotate({ description: "Registry image reference the plan will use." }),
    digest: Schema.optionalKey(Schema.String).annotate({
      description: "Pinned digest, when the plan recorded one.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("build"),
    contentHash: Schema.optionalKey(Schema.String).annotate({
      description: "Build content hash, when the plan recorded one.",
    }),
  }),
]);

const PlannedServiceSchema = Schema.Struct({
  service: Schema.String.annotate({ description: "Service name." }),
  type: Schema.String.annotate({ description: "Resolved service type." }),
  artifact: Schema.optionalKey(PlannedServiceArtifactSchema).annotate({
    description:
      "Planned artifact identity. The same shape as lando info, without build context, arguments, or inline source.",
  }),
});

const UnavailableTaskSourceSchema = Schema.Struct({
  path: Schema.String.annotate({ description: "Known source file for this task." }),
  task: Schema.String.annotate({ description: "Task name within the source." }),
});

const UnavailableTaskFindingSchema = Schema.Struct({
  task: Schema.String.annotate({ description: "Tooling task name without the app: prefix." }),
  source: Schema.optionalKey(UnavailableTaskSourceSchema).annotate({
    description: "Task source identity, when known.",
  }),
  message: Schema.String.annotate({ description: "Human-readable reason the task is unavailable." }),
  remediation: Schema.String.annotate({ description: "Corrective action for the unavailable task." }),
  issues: Schema.Array(ValidationIssue).annotate({
    description: "Bounded structured tooling findings for this task.",
  }),
  omittedIssueCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: "Number of tooling findings omitted from this task's diagnostic budget.",
  }),
});

export const AppCacheRefreshResultSchema = Schema.Struct({
  app: Schema.String,
  commandsCompiled: Schema.Number,
  appCommandCachePath: Schema.optionalKey(Schema.String),
  services: Schema.Array(PlannedServiceSchema).annotate({
    description: "Planned services and their artifact identity. Refresh does not pull or start them.",
  }),
  unavailableTasks: Schema.Array(UnavailableTaskFindingSchema).annotate({
    description:
      "Unavailable tooling tasks with bounded findings, sorted by task name. Cross-cutting LANDO_TOOLING_INVALID warnings retain only code, message, remediation, and context.",
  }),
});
export type AppCacheRefreshResult = typeof AppCacheRefreshResultSchema.Type;

type AppCacheRefreshError =
  | AppPlanResolutionError
  | ProviderError
  | ToolingCompileError
  | PluginManifestError
  | SubscriberLevelMismatchError
  | BunShellScriptDiscoveryError
  | CommandAliasConflictError
  | CommandAliasTargetError
  | CacheError
  | EventError
  | LandoCommandError;

type AppCacheRefreshServices = AppPlanner | LandofileService | PluginRegistry | RuntimeProviderRegistry;

export const buildAppCacheRefreshDocument = (result: AppCacheRefreshResult): UiDocument =>
  uiDocument({
    title: `Refreshed ${result.app}`,
    tone: result.unavailableTasks.length > 0 ? "warn" : "ok",
    sections: [
      ...(result.services.length === 0
        ? []
        : [
            uiSection("Services", [
              uiRows(
                result.services.map((service) => ({
                  label: service.service,
                  tone: "ok",
                  value: service.type,
                })),
              ),
            ]),
          ]),
      ...(result.unavailableTasks.length === 0
        ? []
        : [
            uiSection("Unavailable tooling", [
              uiRows(
                result.unavailableTasks.map((task) => ({
                  label: task.task,
                  tone: "warn",
                  detail: task.message,
                  remedy: task.remediation,
                })),
              ),
            ]),
          ]),
    ],
    footer: `${result.commandsCompiled} ${result.commandsCompiled === 1 ? "command" : "commands"} compiled`,
  });

export const renderPlainAppCacheRefreshResult = (result: AppCacheRefreshResult): string =>
  `refreshed: ${result.app} (${result.commandsCompiled} command${result.commandsCompiled === 1 ? "" : "s"})`;

export const renderAppCacheRefreshResult = (result: AppCacheRefreshResult, ctx?: RenderContext): string =>
  renderUiResult(buildAppCacheRefreshDocument(result), ctx, () => renderPlainAppCacheRefreshResult(result));

const publishCatalogFindings = Effect.fnUntraced(function* (
  entries: ReturnType<typeof compileInspectedAppCommands>,
  inspection: BunShellScriptInspection,
  sourcePath: string,
  redact: (text: string) => string,
) {
  const warned = new Set<string>();
  const unavailableTasks = entries
    .flatMap((entry) => {
      if (entry.sourceKind !== "tooling" || entry._tag !== "Unavailable") return [];
      const diagnostic = entry.diagnostic;
      if (!isToolingDiagnostic(diagnostic)) return [];
      const task = entry.id.slice("app:".length);
      return [
        {
          task,
          ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
          message: diagnostic.message,
          remediation: diagnostic.remediation,
          issues: [...diagnostic.issues],
          omittedIssueCount: diagnostic.omittedIssueCount,
        },
      ];
    })
    .sort((left, right) => (left.task < right.task ? -1 : left.task > right.task ? 1 : 0));
  for (const finding of unavailableTasks) {
    const warning = {
      code: "LANDO_TOOLING_INVALID",
      message: finding.message,
      remediation: finding.remediation,
      context: {
        path: finding.source?.path ?? sourcePath,
        task: finding.task,
      },
    } satisfies LandoCommandWarning;
    yield* publishCommandWarnings([warning]);
  }
  for (const problem of inspection.problems) {
    if (warned.has(problem.id ?? problem.file)) continue;
    warned.add(problem.id ?? problem.file);
    const diagnostic = scriptLoadError(problem, redact);
    const warning = {
      code: "LANDO_SCRIPT_INVALID",
      message: diagnostic.message,
      ...(diagnostic.remediation === undefined ? {} : { remediation: diagnostic.remediation }),
      context: { path: problem.file },
    } satisfies LandoCommandWarning;
    yield* publishCommandWarnings([warning]);
  }
  return unavailableTasks;
});

const refresh = Effect.fn("AppCacheRefresh.refresh")(function* (
  options: AppCacheRefreshOptions,
  implicit: boolean,
): Effect.fn.Return<AppCacheRefreshResult, AppCacheRefreshError, AppCacheRefreshServices> {
  const landofileService = yield* LandofileService;
  const pluginRegistry = yield* PluginRegistry;

  const env = options.env ?? (yield* CliInvocation).env;

  const landofile = yield* loadUserLandofile(landofileService, { env });
  const app = yield* readCommandAppIdentity(landofile.context.appRoot);
  const metadata = implicit ? yield* resolveCommandMetadata(landofile, app) : undefined;
  const { plan, tooling, sourcePath } =
    metadata ??
    (yield* AppPlanner.use((planner) =>
      planner.plan(landofile, { capabilities: options.capabilities, purpose: options.purpose }).pipe(
        Effect.map((plan) => ({
          plan,
          tooling: toolingTaskSetForPlan(plan),
          sourcePath: plan.metadata.source,
        })),
      ),
    ));
  const manifests = yield* pluginRegistry.list;
  if (plan !== undefined && !implicit) {
    yield* publishHostShellWarnings(plan);
    const aliasPolicy = yield* effectiveCommandAliasPolicy(landofile.document.commandAliases);
    yield* publishCommandWarnings(toolingNameShadowWarnings(plan, aliasPolicy, manifests));
    yield* publishCommandWarnings(wildcardRouteTieWarnings(plan));
  }

  const cwd = options.cwd ?? (yield* discoveryCwd());
  const inspection = yield* inspectBunShellScripts({ appRoot: plan?.root ?? app.identity.appRoot });
  const io = inspection.problems.find((problem) => problem.io);
  if (io !== undefined) return yield* Effect.fail(io.error);
  if (plan !== undefined && !implicit) {
    const inputs = yield* readEventCommandInputs(
      Object.values(plan.events ?? {}).flatMap((entries) => entries.map(({ step }) => step)),
    );
    yield* publishCommandWarnings(
      eventTargetWarnings(plan, { landofile, manifests, scripts: inspection, inputs }),
    );
  }
  const redaction = yield* Effect.serviceOption(RedactionService);
  const planValues =
    plan === undefined ? { substring: [], wholeToken: [] } : yield* registerPlanRedaction(plan);
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", { hostEnv: env })
    : createStandaloneRedactor("secrets", {
        hostEnv: env,
        redactionTokens: planValues.substring,
        wholeTokenValues: planValues.wholeToken,
      });
  const provenance = provenanceOf(landofile);
  const entries = yield* Effect.sync(() =>
    compileInspectedAppCommands({
      landofile: landofile.document,
      provenance,
      sourcePath,
      inspection,
      effectiveTooling: tooling.tasks,
      ...(plan === undefined ? {} : { plan }),
      toolingSource: toolingSourceResolverForResolution(tooling, sourcePath),
      redact: redactor.redactString,
    }),
  );
  const unavailableTasks = implicit
    ? []
    : yield* publishCatalogFindings(entries, inspection, sourcePath, redactor.redactString);
  const aliasError = commandAliasRegistrationError({
    app: landofile.document.commandAliases,
    global: yield* globalCommandAliasPolicy,
    entries,
    pluginIds: manifests.flatMap((manifest) =>
      (manifest.contributes?.commands ?? []).map((command) => command.id),
    ),
  });
  if (aliasError !== undefined) yield* Effect.fail(aliasError);

  yield* makeSubscriberRegistrationClosure(manifests).close({
    builtIns: BUILT_IN_COMMAND_IDS,
    appCommandIds: entries.map((entry) => entry.id),
  });

  const servicePlans = Object.values(plan?.services ?? {});
  const appCachePath = yield* writeAppCommandCacheStrict({
    env,
    sourceProjectFiles: plan === undefined ? [] : projectFileSnapshotFor(plan),
    sourceScripts: fingerprintsFromInspection(inspection),
    recordedDataName: app.recordedDataName,
    landofile: landofile.document,
    toolingCollisions: tooling.collisions,
    services: servicePlans.map(({ name }) => name),
    provenance,
    entries,
    cwd,
    ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
  });

  const services = (implicit ? [] : servicePlans)
    .map((service) => {
      const artifact = plannedServiceArtifact(service.artifact);
      return {
        service: String(service.name),
        type: service.type,
        ...(artifact === undefined ? {} : { artifact }),
      };
    })
    .sort((left, right) => (left.service < right.service ? -1 : left.service > right.service ? 1 : 0));

  return {
    app: plan?.name ?? landofile.document.name,
    commandsCompiled: entries.length,
    services,
    unavailableTasks,
    ...(appCachePath === undefined ? {} : { appCommandCachePath: appCachePath }),
  };
});

export const refreshAppCache = (options: AppCacheRefreshOptions) => refresh(options, false);

export const rebuildAppCommandIndex = (options: Omit<AppCacheRefreshOptions, "capabilities" | "purpose">) =>
  refresh({ ...options, capabilities: "declared-first", purpose: "existing" }, true).pipe(Effect.asVoid);
