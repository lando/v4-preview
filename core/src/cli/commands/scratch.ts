import {
  type FollowLogsAppOptions,
  type LogsAppError,
  type LogsAppResult,
  followLogsForPlan,
  followLogsForUnrecorded,
  logsForPlan,
  logsForUnrecorded,
  unreadableServiceError,
  validateSince,
} from "@lando/engine/operations/logs";
import { resolveScratchIsolation } from "@lando/engine/scratch-app/isolation-options";
import { unrecordedScratchApp } from "@lando/engine/scratch-app/leftovers";
import { emitOptionalStdout } from "@lando/renderer/output";
import type {
  AppPlacementError,
  AppResolveError,
  DebuggerHostUnavailableError,
  LandofileVersionConstraintError,
  NoProviderInstalledError,
  ScratchAppNotFoundError,
  StateStoreError,
} from "@lando/sdk/errors";
import {
  type RouteUrlBindingError,
  ScratchAppError,
  ScratchAppIdInvalidError,
  ScratchSourceUnresolvedError,
} from "@lando/sdk/errors";
import { AbsolutePath, IsolateMode, OwnedResourcesCleanupResult, StartAppResult } from "@lando/sdk/schema";
import type {
  ProviderError,
  ScratchAcquireInput,
  ScratchGcOptions,
  ScratchGcReport,
  ScratchHandle,
  ScratchSource,
} from "@lando/sdk/services";
import {
  CommandStop,
  type PathsService,
  RuntimeProviderRegistry,
  ScratchAppService,
  ScratchPublishedRoute,
} from "@lando/sdk/services";
import {
  type UiDocument,
  uiKv,
  uiList,
  uiRows,
  uiSection,
  uiTable,
  uiVerdict,
  worstUiTone,
} from "@lando/sdk/ui";
import { Effect, Result, Schema } from "effect";
import { mergeAnswerSources, parseAnswerFlags, readAnswersFile } from "../prompts/answer-flags";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { extractSpecAbortSignal } from "../spec/command-spec";
import { commandResultFormatAmong, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";
import { patternRouteText } from "./connection-summary";
import { renderLogsAppResult } from "./logs";
import { withRecipeTsAuthority } from "./recipe-ts-authorization";
import { SCRATCH_STATUS_TONES, summaryToneFromTable } from "./service-summary";

export interface ScratchStartOptions {
  readonly fork?: boolean;
  readonly from?: string;
  readonly source?: string;
  readonly detach?: boolean;
  readonly name?: string;
  readonly answers?: Record<string, string>;
  readonly answersFile?: string;
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
  readonly recipeTsConsent?: ScratchAcquireInput["recipeTsConsent"];
  readonly isolate?: IsolateMode;
  readonly cwdMountTarget?: string;
  readonly shareGlobalStorage?: boolean;
  readonly excludes?: NonNullable<ScratchAcquireInput["excludes"]>;
  readonly keepOnFailure?: boolean;
  readonly noLocalOverrides?: boolean;
  readonly noHostnameSuffix?: boolean;
  readonly hostnames?: ReadonlyArray<string>;
  readonly signal?: AbortSignal;
}

const isIsolationMode = Schema.is(IsolateMode);

export interface ScratchStartResult {
  readonly handle: ScratchHandle;
  readonly detached: boolean;
  readonly rendered?: boolean;
}

// Registry digests identify acquisition inputs, not a public scratch source.
export const ScratchSourceResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("fork") }),
  Schema.Struct({ kind: Schema.Literal("recipe"), ref: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("config") }),
]);

export const ScratchAppRefResultSchema = Schema.Struct({
  kind: Schema.Literals(["user", "global", "scratch"]),
  id: Schema.String,
  root: AbsolutePath,
});

export const ScratchHandleResultSchema = Schema.Struct({
  id: Schema.String,
  app: ScratchAppRefResultSchema,
  credentialChanges: StartAppResult.fields.credentialChanges,
});

export const ScratchSummaryResultSchema = Schema.Struct({
  id: Schema.String,
  app: ScratchAppRefResultSchema,
  source: ScratchSourceResultSchema,
  mode: Schema.Literals(["full", "baked", "cwd"]),
  created: Schema.String,
  status: Schema.Literals(["attached", "detached", "orphan"]),
});

export const ScratchListResultSchema = Schema.Array(ScratchSummaryResultSchema);
export type ScratchListResult = typeof ScratchListResultSchema.Type;

const ScratchMountPointResultSchema = Schema.Struct({
  service: Schema.String,
  target: Schema.String,
  source: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["app", "bind", "tmpfs", "volume"]),
  readOnly: Schema.Boolean,
});

const ScratchNetworkMembershipResultSchema = Schema.Struct({
  perAppBridge: Schema.optionalKey(Schema.String),
  sharedNetwork: Schema.optionalKey(Schema.String),
});

const ScratchEndpointResultSchema = Schema.Struct({
  protocol: Schema.String,
  port: Schema.optionalKey(Schema.Number),
  name: Schema.optionalKey(Schema.String),
});

const ScratchServiceEndpointsResultSchema = Schema.Struct({
  service: Schema.String,
  endpoints: Schema.Array(ScratchEndpointResultSchema),
});

export const ScratchInfoResultSchema = Schema.Struct({
  id: Schema.String,
  app: ScratchAppRefResultSchema,
  source: ScratchSourceResultSchema,
  mode: Schema.Literals(["full", "baked", "cwd"]),
  created: Schema.String,
  status: Schema.Literals(["attached", "detached", "orphan"]),
  mounts: Schema.Array(ScratchMountPointResultSchema),
  network: ScratchNetworkMembershipResultSchema,
  endpoints: Schema.Array(ScratchServiceEndpointsResultSchema),
  routes: Schema.optionalKey(Schema.Array(ScratchPublishedRoute)).annotate({
    description:
      "Routes the router confirms for this scratch. An exact entry carries its URL; a pattern entry has none. Present only when the scratch declares enabled routes; empty when none are confirmed.",
  }),
});

export type ScratchInfoResult = typeof ScratchInfoResultSchema.Type;

export const ScratchStartResultSchema = Schema.Struct({
  handle: ScratchHandleResultSchema,
  detached: Schema.Boolean,
  rendered: Schema.optionalKey(Schema.Boolean),
});

export const ScratchGcReportResultSchema = Schema.Struct({
  inspected: Schema.Number,
  candidates: Schema.Array(Schema.String),
  reaped: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
  skipped: OwnedResourcesCleanupResult.fields.skipped,
});

export type ScratchListFormat = "json" | "table";

type ScratchStartError =
  | RouteUrlBindingError
  | AppPlacementError
  | ScratchSourceUnresolvedError
  | ScratchAppError
  | DebuggerHostUnavailableError
  | LandofileVersionConstraintError;
type ScratchIdCommandError = ScratchAppIdInvalidError | ScratchAppNotFoundError | ScratchAppError;

export const waitForAbortSignal = (signal: AbortSignal | undefined): Effect.Effect<void> => {
  if (signal === undefined) return Effect.never;
  return Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });
};

const stringArrayFlag = (flags: Record<string, unknown>, key: string): ReadonlyArray<string> => {
  const value = flags[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
};

export const scratchStartOptionsFromInput = (input: unknown): ScratchStartOptions => {
  const flags = specFlagsOf(input);
  const answers = parseAnswerFlags(
    mergeAnswerSources(stringArrayFlag(flags, "answer"), stringArrayFlag(flags, "option")),
  );
  const isolate = isIsolationMode(flags.isolate) ? flags.isolate : undefined;
  const cwdMountTarget = flags["mount-cwd"];
  const signal = extractSpecAbortSignal(input);
  const excludes = stringArrayFlag(flags, "exclude");
  const hostnames = stringArrayFlag(flags, "hostname");
  return {
    fork: flags.fork === true,
    ...(typeof flags.from === "string" ? { from: flags.from } : {}),
    ...(typeof flags.source === "string" ? { source: flags.source } : {}),
    detach: flags.detach === true,
    ...(typeof flags.name === "string" ? { name: flags.name } : {}),
    answers,
    ...(typeof flags.answers === "string" ? { answersFile: flags.answers } : {}),
    yes: flags.yes === true,
    ...withRecipeTsAuthority(input),
    nonInteractive:
      flags.interactive === true
        ? false
        : flags["no-interactive"] === true || flags["non-interactive"] === true,
    ...(isolate === undefined ? {} : { isolate }),
    ...(typeof cwdMountTarget === "string" ? { cwdMountTarget } : {}),
    ...(flags["share-global-storage"] === true ? { shareGlobalStorage: true } : {}),
    ...(excludes.length === 0 ? {} : { excludes }),
    ...(flags["keep-on-failure"] === true ? { keepOnFailure: true } : {}),
    ...(flags["no-local-overrides"] === true ? { noLocalOverrides: true } : {}),
    ...(flags["no-hostname-suffix"] === true ? { noHostnameSuffix: true } : {}),
    ...(hostnames.length === 0 ? {} : { hostnames }),
    ...(signal === undefined ? {} : { signal }),
  };
};

export const scratchIdFromInput = (input: unknown): string => stringFlag(specArgsOf(input), "id") ?? "";

export const scratchListFormatFromInput = (input: unknown): ScratchListFormat =>
  commandResultFormatAmong(input, ["json", "table"], "table");

const unresolvedSource = (
  message: string,
  source: string,
  remediation = "Pass exactly one of --fork or --from <recipe-ref>.",
): ScratchSourceUnresolvedError =>
  new ScratchSourceUnresolvedError({
    message,
    source,
    attempts: [],
    remediation,
  });

const validateScratchId = (id: string): Effect.Effect<string, ScratchAppIdInvalidError> => {
  if (id.trim().length > 0) return Effect.succeed(id);
  return Effect.fail(
    new ScratchAppIdInvalidError({
      message: "A scratch app id or name is required.",
      id,
      remediation:
        "Pass a scratch id or the --name it was started with, e.g. `lando apps:scratch:info scratch-my-app-abc123`.",
    }),
  );
};

export const classifyScratchStart = (
  options: ScratchStartOptions,
): Result.Result<ScratchAcquireInput["source"], ScratchSourceUnresolvedError | ScratchAppError> => {
  const hasFork = options.fork === true;
  const from = options.from?.trim();

  if (!hasFork && options.source !== undefined) {
    return Result.fail(
      unresolvedSource(
        "apps:scratch:start --source <path> requires --fork.",
        from ? `recipe:${from}` : "none",
        "Pass --fork with --source <path>, or drop --source.",
      ),
    );
  }
  // An implicit fork has always treated a blank --from as absent. A targeted fork
  // must not authorize app-local imports when --from was explicitly supplied.
  const source: ScratchAcquireInput["source"] | undefined =
    hasFork && (options.source === undefined ? !from : from === undefined)
      ? options.source === undefined
        ? { kind: "fork" }
        : { kind: "fork", path: options.source }
      : !hasFork && from
        ? { kind: "recipe", ref: from }
        : undefined;
  if (source === undefined)
    return Result.fail(
      unresolvedSource(
        "apps:scratch:start requires exactly one of --fork or --from <recipe-ref>.",
        hasFork ? `fork+recipe:${from}` : "none",
      ),
    );
  return Result.map(resolveScratchIsolation(source, options), () => source);
};

export const scratchStart = (
  options: ScratchStartOptions = {},
): Effect.Effect<ScratchStartResult, ScratchStartError, ScratchAppService> =>
  Effect.suspend(() =>
    Result.match(classifyScratchStart(options), {
      onFailure: Effect.fail,
      onSuccess: (source) => scratchStartWithSource(options, source),
    }),
  );

export const scratchStartWithSource = Effect.fn("Scratch.start")(function* (
  options: ScratchStartOptions,
  source: ScratchAcquireInput["source"],
) {
  const service = yield* ScratchAppService;
  const fileAnswers =
    options.answersFile === undefined
      ? {}
      : yield* Effect.tryPromise({
          try: () => readAnswersFile(options.answersFile as string),
          catch: (cause) =>
            new ScratchAppError({
              message: "Could not read scratch answers file.",
              operation: "acquire",
              cause,
              remediation: "Pass a readable JSON object of string answers via --answers <file>.",
            }),
        });
  const answers = { ...fileAnswers, ...(options.answers ?? {}) };
  const acquireBase = {
    source,
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(Object.keys(answers).length === 0 ? {} : { answers }),
    ...(options.yes === undefined ? {} : { yes: options.yes }),
    ...(options.nonInteractive === undefined ? {} : { nonInteractive: options.nonInteractive }),
    ...(options.recipeTsConsent === undefined ? {} : { recipeTsConsent: options.recipeTsConsent }),
    ...(options.isolate === undefined ? {} : { isolate: options.isolate }),
    ...(options.cwdMountTarget === undefined ? {} : { cwdMountTarget: options.cwdMountTarget }),
    ...(options.shareGlobalStorage === undefined ? {} : { shareGlobalStorage: options.shareGlobalStorage }),
    ...(options.excludes === undefined ? {} : { excludes: options.excludes }),
    ...(options.keepOnFailure === undefined ? {} : { keepOnFailure: options.keepOnFailure }),
    ...(options.noLocalOverrides === undefined ? {} : { noLocalOverrides: options.noLocalOverrides }),
    ...(options.noHostnameSuffix === undefined ? {} : { noHostnameSuffix: options.noHostnameSuffix }),
    ...(options.hostnames === undefined ? {} : { hostnames: options.hostnames }),
  };

  if (options.detach === true) {
    const handle = yield* Effect.scoped(service.acquire({ ...acquireBase, detached: true }));
    return { handle, detached: true };
  }

  // Foreground: hold the acquire scope open until the user signals exit or the host requests a
  // stop; the scope's destroy finalizer then tears the scratch down. Print "started" before
  // blocking, so the post-run renderer is suppressed (`rendered: true`) to avoid a duplicate line.
  const stop = (yield* CommandStop).requested;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* service.acquire({ ...acquireBase, detached: false });
      yield* emitOptionalStdout(`started: ${handle.id} (press Ctrl-C to stop and destroy)\n`);
      yield* Effect.raceFirst(stop, waitForAbortSignal(options.signal));
      return { handle, detached: false, rendered: true } satisfies ScratchStartResult;
    }),
  );
});

export const renderScratchStartResult = (
  result: ScratchStartResult,
  ctx?: RenderContext,
): string | undefined => {
  if (result.rendered === true) return undefined;
  if (result.detached) return result.handle.id;
  return renderUiResult(
    uiVerdict({
      title: "Scratch started",
      tone: "ok",
      variant: "compact",
      subtitle: result.handle.id,
    }),
    ctx,
    () => `started: ${result.handle.id}`,
  );
};

const scratchSourceResult = (source: ScratchSource): typeof ScratchSourceResultSchema.Type =>
  source.kind === "config" ? { kind: "config" } : source;

export const scratchList = (): Effect.Effect<ScratchListResult, ScratchAppError, ScratchAppService> =>
  Effect.flatMap(ScratchAppService, (service) =>
    service
      .list()
      .pipe(Effect.map((rows) => rows.map((row) => ({ ...row, source: scratchSourceResult(row.source) })))),
  );

export const scratchSourceLabel = (source: typeof ScratchSourceResultSchema.Type): string =>
  source.kind === "recipe" ? `recipe:${source.ref}` : source.kind;

const scratchStatusTone = summaryToneFromTable(SCRATCH_STATUS_TONES, "info");

export const buildScratchListSummary = (result: ScratchListResult): UiDocument => {
  const rows = result.map((entry) => ({
    label: entry.id,
    tone: scratchStatusTone(entry.status),
    value: entry.status,
    fieldLayout: "aligned" as const,
    fields: [
      { label: "source", value: scratchSourceLabel(entry.source) },
      { label: "mode", value: entry.mode },
      { label: "created", value: entry.created },
    ],
  }));
  return {
    title: "Scratch apps",
    subtitle: `${result.length} ${result.length === 1 ? "app" : "apps"}`,
    tone: result.length === 0 ? "info" : worstUiTone(rows.map((row) => row.tone)),
    sections: [uiSection("instances", [uiRows(rows, { empty: "No scratch apps found." })])],
    footer: `${result.length} scratch apps`,
  };
};

export const renderScratchListResult = (
  result: ScratchListResult,
  _format: ScratchListFormat = "table",
  ctx?: RenderContext,
): string =>
  renderUiResult(buildScratchListSummary(result), ctx, () => {
    if (result.length === 0) return "No scratch apps found.";
    const rows = result.map((entry) =>
      [entry.id, scratchSourceLabel(entry.source), entry.mode, entry.created, entry.status].join("\t"),
    );
    return ["ID\tSOURCE\tMODE\tCREATED\tSTATUS", ...rows].join("\n");
  });

export const scratchGc = (
  options: ScratchGcOptions = {},
): Effect.Effect<ScratchGcReport, ScratchAppError, ScratchAppService> =>
  Effect.flatMap(ScratchAppService, (service) => service.gc(options));

export const renderScratchGcReport = (report: ScratchGcReport, ctx?: RenderContext): string => {
  const skipped = report.skipped ?? [];
  return renderUiResult(
    {
      title: "Scratch garbage collection",
      tone: report.errors.length > 0 || skipped.length > 0 ? "warn" : "ok",
      blocks: [
        uiKv([
          { label: "inspected", value: String(report.inspected) },
          { label: "candidates", value: String(report.candidates.length) },
          { label: "reaped", value: String(report.reaped.length) },
          ...(skipped.length === 0
            ? []
            : [{ label: "skipped", value: String(skipped.length), tone: "warn" as const }]),
          {
            label: "errors",
            value: String(report.errors.length),
            ...(report.errors.length > 0 ? { tone: "error" } : {}),
          },
        ]),
      ],
      sections: [
        ...(report.candidates.length === 0
          ? []
          : [uiSection("candidates", [uiList(report.candidates, { style: "bullet" })])]),
        ...(skipped.length === 0
          ? []
          : [
              uiSection("skipped", [
                uiList(
                  skipped.map((entry) => `${entry.appId} ${entry.resource}: ${entry.reason}`),
                  { style: "bullet" },
                ),
              ]),
            ]),
      ],
      footer: `${report.reaped.length} reaped`,
    },
    ctx,
    () =>
      [
        `inspected: ${report.inspected}`,
        `candidates: ${report.candidates.length}`,
        ...report.candidates.map((id) => `  ${id}`),
        `reaped: ${report.reaped.length}`,
        `errors: ${report.errors.length}`,
        ...(skipped.length === 0
          ? []
          : [
              `skipped: ${skipped.length}`,
              ...skipped.map((entry) => `  ${entry.appId} ${entry.resource}: ${entry.reason}`),
            ]),
      ].join("\n"),
  );
};

export const scratchResolve = (
  id: string,
): Effect.Effect<ScratchHandle, ScratchIdCommandError, ScratchAppService> =>
  Effect.flatMap(validateScratchId(id), (validId) =>
    Effect.flatMap(ScratchAppService, (service) => service.resolveById(validId)),
  );

export const scratchInfo = (
  id: string,
): Effect.Effect<ScratchInfoResult, ScratchIdCommandError, ScratchAppService> =>
  Effect.flatMap(validateScratchId(id), (validId) =>
    Effect.flatMap(ScratchAppService, (service) =>
      service
        .info(validId)
        .pipe(Effect.map((info) => ({ ...info, source: scratchSourceResult(info.source) }))),
    ),
  );

const renderInfoMounts = (info: ScratchInfoResult): ReadonlyArray<string> => {
  if (info.mounts.length === 0) return ["mounts: (none)"];
  return [
    "mounts:",
    ...info.mounts.map((mount) => {
      const origin = mount.source === undefined ? "" : ` <- ${mount.source}`;
      const flags = mount.readOnly ? `${mount.kind},ro` : mount.kind;
      return `  ${mount.service} ${mount.target}${origin} (${flags})`;
    }),
  ];
};

const renderInfoEndpoints = (info: ScratchInfoResult): ReadonlyArray<string> => {
  const lines = info.endpoints.flatMap((service) =>
    service.endpoints.map((endpoint) => {
      const port = endpoint.protocol === "unix" ? "" : `:${endpoint.port}`;
      const name = endpoint.name === undefined ? "" : ` (${endpoint.name})`;
      return `  ${service.service} ${endpoint.protocol}${port}${name}`;
    }),
  );
  return lines.length === 0 ? ["endpoints: (none)"] : ["endpoints:", ...lines];
};

const renderInfoNetwork = (info: ScratchInfoResult): string => {
  const parts: string[] = [];
  if (info.network.perAppBridge !== undefined) parts.push(`bridge=${info.network.perAppBridge}`);
  if (info.network.sharedNetwork !== undefined) parts.push(`shared=${info.network.sharedNetwork}`);
  return `network: ${parts.length === 0 ? "(none)" : parts.join(", ")}`;
};

export const renderScratchInfoResult = (
  result: ScratchInfoResult,
  _format: ScratchListFormat = "table",
  ctx?: RenderContext,
): string => {
  const networkParts: string[] = [];
  if (result.network.perAppBridge !== undefined) networkParts.push(`bridge=${result.network.perAppBridge}`);
  if (result.network.sharedNetwork !== undefined) networkParts.push(`shared=${result.network.sharedNetwork}`);
  const endpointRows = result.endpoints.flatMap((service) =>
    service.endpoints.map((endpoint) => [
      service.service,
      `${endpoint.protocol}${endpoint.protocol === "unix" ? "" : `:${endpoint.port}`}`,
      endpoint.name ?? "-",
    ]),
  );
  return renderUiResult(
    {
      title: `Scratch ${result.id}`,
      tone: scratchStatusTone(result.status),
      blocks: [
        uiKv([
          { label: "status", value: result.status, tone: scratchStatusTone(result.status) },
          { label: "source", value: scratchSourceLabel(result.source) },
          { label: "mode", value: result.mode },
          { label: "created", value: result.created },
          { label: "root", value: result.app.root },
          { label: "network", value: networkParts.length === 0 ? "(none)" : networkParts.join(", ") },
        ]),
      ],
      sections: [
        uiSection("mounts", [
          uiTable(
            ["SERVICE", "TARGET", "SOURCE", "FLAGS"],
            result.mounts.map((mount) => [
              mount.service,
              mount.target,
              mount.source ?? "-",
              mount.readOnly ? `${mount.kind},ro` : mount.kind,
            ]),
            { empty: "(none)" },
          ),
        ]),
        uiSection("endpoints", [uiTable(["SERVICE", "ENDPOINT", "NAME"], endpointRows, { empty: "(none)" })]),
        ...(result.routes === undefined
          ? []
          : [
              uiSection("routes", [
                uiRows(
                  result.routes.map((route) => ({
                    label: route.service,
                    value: route.hostMatch === "exact" ? route.url : patternRouteText(route),
                    ...(route.hostMatch === "exact" ? { href: route.url } : {}),
                  })),
                  { empty: "(none confirmed by the router)" },
                ),
              ]),
            ]),
      ],
      footer: result.status,
    },
    ctx,
    () =>
      [
        `id: ${result.id}`,
        `source: ${scratchSourceLabel(result.source)}`,
        `mode: ${result.mode}`,
        `created: ${result.created}`,
        `status: ${result.status}`,
        `root: ${result.app.root}`,
        renderInfoNetwork(result),
        ...renderInfoMounts(result),
        ...renderInfoEndpoints(result),
        ...(result.routes === undefined
          ? []
          : result.routes.length === 0
            ? ["routes: (none confirmed by the router)"]
            : [
                "routes:",
                ...result.routes.map(
                  (route) =>
                    `  ${route.service} ${route.hostMatch === "exact" ? route.url : patternRouteText(route)}`,
                ),
              ]),
      ].join("\n"),
  );
};

export const scratchStop = (
  id: string,
): Effect.Effect<ScratchHandle, ScratchIdCommandError, ScratchAppService> =>
  Effect.flatMap(validateScratchId(id), (validId) =>
    Effect.flatMap(ScratchAppService, (service) => service.stop(validId)),
  );

export const renderScratchStopResult = (result: ScratchHandle, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: "Scratch stopped and destroyed",
      tone: "ok",
      variant: "compact",
      subtitle: result.id,
    }),
    ctx,
    () => `stopped and destroyed: ${result.id}`,
  );

export const scratchDestroy = (
  id: string,
  options: { readonly keepVolumes?: boolean } = {},
): Effect.Effect<ScratchHandle, ScratchIdCommandError, ScratchAppService> =>
  Effect.flatMap(validateScratchId(id), (validId) =>
    Effect.flatMap(ScratchAppService, (service) => service.destroy(validId, options)),
  );

export const renderScratchDestroyResult = (result: ScratchHandle, ctx?: RenderContext): string =>
  renderUiResult(
    uiVerdict({
      title: "Scratch destroyed",
      tone: "ok",
      variant: "compact",
      subtitle: result.id,
    }),
    ctx,
    () => `destroyed: ${result.id}`,
  );

export type ScratchLogsOptions = Pick<FollowLogsAppOptions, "services" | "tail" | "since" | "source">;
export type ScratchLogsError =
  | ScratchIdCommandError
  | LogsAppError
  | AppResolveError
  | ProviderError
  | NoProviderInstalledError
  | StateStoreError;
type ScratchLogsServices = PathsService | ScratchAppService | RuntimeProviderRegistry;

/**
 * Resolves applied log evidence exactly, never the acquisition plan cache: the scratch registry
 * handle names the root, and only that root's recorded plan proves what actually runs.
 */
const scratchAppliedPlan = Effect.fnUntraced(function* (id: string) {
  const handle = yield* scratchResolve(id);
  const registry = yield* RuntimeProviderRegistry;
  const discovered = yield* registry.resolveAppliedPlan(
    handle.app.root,
    { kind: "scratch", id: handle.id },
    "exact",
  );
  const plan = discovered === undefined ? undefined : yield* registry.readAppliedPlanStrict(discovered);
  return {
    handle,
    plan:
      plan?.id === handle.id &&
      discovered !== undefined &&
      (plan.identity?.appRoot ?? plan.root) === (discovered.identity?.appRoot ?? discovered.root)
        ? plan
        : undefined,
  };
});

/** Neither a plan nor a container exists, so there is nothing to read and no service to name. */
const emptyScratchLogs = Effect.fnUntraced(function* (
  handle: ScratchHandle,
  options: ScratchLogsOptions,
): Effect.fn.Return<LogsAppResult, LogsAppError> {
  yield* validateSince(options.since);
  const requested = options.services?.[0];
  if (requested !== undefined) return yield* Effect.fail(unreadableServiceError(requested, []));
  return { app: handle.id, lines: [] };
});

export const scratchLogs = Effect.fn("Scratch.logs")(function* (
  id: string,
  options: ScratchLogsOptions = {},
): Effect.fn.Return<LogsAppResult, ScratchLogsError, ScratchLogsServices> {
  const { handle, plan } = yield* scratchAppliedPlan(id);
  if (plan !== undefined) return yield* logsForPlan(plan, options);
  const unrecorded = yield* unrecordedScratchApp(handle);
  return yield* unrecorded === undefined
    ? emptyScratchLogs(handle, options)
    : logsForUnrecorded(unrecorded, options);
});

export const followScratchLogs = Effect.fn("Scratch.followLogs")(function* (
  id: string,
  options: FollowLogsAppOptions = {},
): Effect.fn.Return<LogsAppResult, ScratchLogsError, ScratchLogsServices> {
  const { handle, plan } = yield* scratchAppliedPlan(id);
  if (plan !== undefined) return yield* followLogsForPlan(plan, options);
  const unrecorded = yield* unrecordedScratchApp(handle);
  return yield* unrecorded === undefined
    ? emptyScratchLogs(handle, options)
    : followLogsForUnrecorded(unrecorded, options);
});

export const renderScratchLogsResult = renderLogsAppResult;
