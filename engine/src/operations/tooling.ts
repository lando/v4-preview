import { join } from "node:path";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import { LANDOFILE_NAME, findAppRoot } from "@lando/landofile/discovery";
import { requiresProvider } from "@lando/landofile/tooling-normalize";
import { RedactionService } from "@lando/redaction/service";

import type { ToolingError, ToolingResult } from "@lando/sdk/app";
import { projectToolingDiagnostic } from "@lando/sdk/command-result";
import {
  type ComposeKeyRejectedError,
  type LandofileLoadExpressionError,
  ToolingCompileError,
  type ToolingDisabledError,
  type ToolingInputError,
} from "@lando/sdk/errors";
import type {
  AppPlan,
  Environment,
  HostTerminal,
  ToolingInputRevision,
  ToolingInvocationInput,
} from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import {
  type AppPlanner,
  ConfigService,
  type EnvironmentValueResolver,
  EventService,
  LandofileService,
  type ProcessRunner,
  type RuntimeProviderRegistry,
  type ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result } from "effect";
import { resolveAgentEnvForwardAllowlist } from "../config/agent-env-policy.ts";
import { readRouterDefaultDomain } from "../config/router-default-domain.ts";
import { preflightEnvironment } from "../execution/environment-preflight.ts";
import {
  type ResolvedAppTarget,
  loadUserLandofile,
  loadUserLandofileAt,
  reloadAppliedTargetAsDesired,
  userAppRef,
} from "../landofile/app-resolution.ts";
import { resolveConnectionClientTask } from "../planner/connection-client-task.ts";
import { invocationToolingForPlan } from "../planner/invocation-authority.ts";
import { materializeLandofileScopesForPlan } from "../planner/landofile-scopes.ts";
import { scratchNamedLandofile } from "../scratch-app/identity.ts";
import { InlineScratchInvocation } from "../services/event-command-executor.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { registerPlanRedaction } from "../services/plan-redaction.ts";
import { reservedToolingNameConflict } from "./reserved-aliases.ts";

import { runBracketedInvocations } from "./tooling-bracket.ts";
import { runBunShellTooling } from "./tooling-bun-script.ts";
import type { ToolingConsent } from "./tooling-consent.ts";
import type { AskMissingToolingInput } from "./tooling-input-admission.ts";
import { withToolingOutput } from "./tooling-output.ts";
import { resolveToolingPlan } from "./tooling-plan.ts";
import { prepareToolingInvocation } from "./tooling-prepare.ts";
import { withLiveToolingTree } from "./tooling-progress.ts";
import { type ConfirmParkedStart, prepareToolingContainerStep } from "./tooling-selected-start.ts";

export interface RunToolingOptions extends ToolingConsent {
  readonly name: string;
  readonly expectedInputRevision?: ToolingInputRevision;
  readonly input?: ToolingInvocationInput;
  /** Asks for declared inputs this invocation left out; only an interactive terminal caller sets it. */
  readonly askMissingInput?: AskMissingToolingInput;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: Environment;
  readonly cacheRoot?: string;
  readonly tty?: boolean;
  readonly hostTerminal?: HostTerminal;
  readonly stdinStream?: ToolingInvocation["stdinStream"];
  readonly terminalResize?: ToolingInvocation["terminalResize"];
  readonly signal?: AbortSignal;
  /** Lets a person at a terminal start a step's service parked after its own command stopped it. */
  readonly confirmParkedStart?: ConfirmParkedStart;
}

export type RunToolingResult = ToolingResult & {
  readonly redactionTokens?: ReadonlyArray<string>;
};
export type { ConfirmDestructiveTooling } from "./tooling-consent.ts";
export { type AskMissingToolingInput, protectSuppliedValues } from "./tooling-input-admission.ts";
export type { ToolingResult };

export const runToolingRedactionTokens = (result: RunToolingResult): ReadonlyArray<string> =>
  result.redactionTokens ?? [];

type RunToolingError =
  | ToolingError
  | ComposeKeyRejectedError
  | LandofileLoadExpressionError
  | ToolingDisabledError
  | ToolingInputError;

type RunToolingServices =
  | ProcessRunner
  | EnvironmentValueResolver
  | AppPlanner
  | ConfigService
  | LandofileService
  | PrivateFileAccessService
  | RuntimeProviderRegistry
  | ToolingEngine;

export const runTooling = Effect.fn("AppOperation.tooling")(function* (
  options: RunToolingOptions,
  target?: ResolvedAppTarget,
): Effect.fn.Return<RunToolingResult, RunToolingError, RunToolingServices> {
  yield* preflightEnvironment(options.env);
  const landofileService = yield* LandofileService;

  // One authored snapshot per invocation: an applied-only handle replaces this with the
  // Landofile its replanned target carries, and every later step compiles from that snapshot.
  let loadedLandofile =
    target === undefined
      ? yield* loadUserLandofile(landofileService)
      : (target.landofile ?? (yield* loadUserLandofileAt(landofileService, target.root)));
  // An inline scratch has only its retained declarations, never scripts discovered in a copy or parent.
  const inlineScratch = target?.app.kind === "scratch" && target.source?.kind === "inline";
  const appRoot = inlineScratch ? undefined : yield* findAppRoot(options.cwd ?? target?.root);
  const toolingLookupKey = options.name.startsWith("app:") ? options.name.slice(4) : options.name;

  if (target === undefined) {
    const authoredTaskNames = new Set(Object.keys(loadedLandofile.document.tooling ?? {}));
    const servicesCanContributeTooling = Object.keys(loadedLandofile.document.services ?? {}).length > 0;
    if (!servicesCanContributeTooling && !authoredTaskNames.has(toolingLookupKey) && appRoot !== undefined) {
      const scriptResult = yield* runBunShellTooling(options, appRoot);
      if (scriptResult !== undefined) return scriptResult;
    }
  }

  // Tooling is authored configuration. An applied-only handle replans the Landofile at its
  // recorded root in the mode ordinary tooling planning uses, so a host-only task needs no
  // reachable provider; a file that now describes another app or root is refused before any
  // task or script runs.
  let plan: AppPlan;
  if (target === undefined) {
    const resolved = yield* Effect.result(resolveToolingPlan({ landofile: loadedLandofile, appRoot }));
    if (Result.isFailure(resolved)) {
      if (appRoot !== undefined) {
        const scriptResult = yield* runBunShellTooling(options, appRoot);
        if (scriptResult !== undefined) return scriptResult;
      }
      return yield* Effect.fail(resolved.failure);
    }
    plan = resolved.success;
  } else if (target.phase === "applied") {
    const desired = yield* reloadAppliedTargetAsDesired(target, {
      capabilities: "available",
      purpose: "existing",
    }).pipe(Effect.result);
    if (Result.isFailure(desired)) {
      if (desired.failure._tag === "AppResolveError") return yield* Effect.fail(desired.failure);
      if (appRoot !== undefined) {
        const scriptResult = yield* runBunShellTooling(options, appRoot);
        if (scriptResult !== undefined) return scriptResult;
      }
      return yield* Effect.fail(desired.failure);
    }
    plan = desired.success.plan;
    loadedLandofile = desired.success.landofile ?? loadedLandofile;
  } else {
    plan = target.plan;
  }
  const authoredTaskNames = new Set(Object.keys(loadedLandofile.document.tooling ?? {}));

  // Captured or freshly loaded declarations stay authoritative over the plan, so they
  // need the same deferred-scope resolution the planner applied, or an authored
  // `{{ app.name }}` would reach the container as literal text. This runs only
  // once a plan exists so the script fallback above keeps its old inputs.
  const config = yield* ConfigService;
  const globalConfig = yield* config.load;
  const landofileRoot = loadedLandofile.context.appRoot;
  const serviceScoped = yield* materializeLandofileScopesForPlan(
    {
      landofile: inlineScratch ? scratchNamedLandofile(loadedLandofile, plan.id) : loadedLandofile,
      appRoot: landofileRoot,
      landofilePath: join(landofileRoot, LANDOFILE_NAME),
      globalConfig,
    },
    plan,
  );
  const landofile = serviceScoped.document;
  const { tooling, sites, environmentSites, toolingSource } = yield* invocationToolingForPlan(
    serviceScoped,
    plan,
    readRouterDefaultDomain(globalConfig),
  );
  const task = tooling[toolingLookupKey];
  const reservedConflict = reservedToolingNameConflict(toolingLookupKey);

  if (task !== undefined && reservedConflict !== undefined) {
    return yield* Effect.fail(reservedConflict);
  }

  if (task === undefined) {
    if (appRoot !== undefined) {
      const scriptResult = yield* runBunShellTooling({ ...options, plan }, appRoot);
      if (scriptResult !== undefined) return scriptResult;
    }
    const planValues = yield* registerPlanRedaction(plan);
    const redaction = yield* Effect.serviceOption(RedactionService);
    const redactor = Option.isSome(redaction)
      ? yield* redaction.value.forProfile("secrets")
      : createRedactor("secrets", { values: planValues.substring, wholeTokenValues: planValues.wholeToken });
    return yield* Effect.fail(
      new ToolingCompileError(
        projectToolingDiagnostic(
          {
            _tag: "ToolingCompileError",
            message: `Unknown tooling command: ${options.name}.`,
            tool: options.name,
            remediation: "Check the task name with `lando help`.",
            issues: [],
            omittedIssueCount: 0,
          },
          redactor,
        ),
      ),
    );
  }

  const source = {
    ...toolingSource(toolingLookupKey),
    task: toolingLookupKey,
  };
  const agentEnvAllowlist = yield* resolveAgentEnvForwardAllowlist(
    landofile.agentEnv,
    (yield* HostExecutionDefaults)?.env ?? process.env,
  );
  const client = yield* resolveConnectionClientTask({
    plan,
    name: toolingLookupKey,
    task,
    sites: sitesUnder(sites, ["tooling", toolingLookupKey]),
    currentLandofile: landofile,
  });
  const compileOptions = {
    ...options,
    lookupKey: toolingLookupKey,
    task: client.task,
    source,
    agentEnvAllowlist,
  };
  const compiled = yield* prepareToolingInvocation({
    plan,
    options: compileOptions,
    sites: client.sites,
    environmentSites: sitesUnder(environmentSites, ["tooling", toolingLookupKey]),
    bracketed: true,
  });
  const invocations = compiled.invocations;
  const planValues = yield* registerPlanRedaction(
    plan,
    invocations.map((invocation) =>
      Object.fromEntries(
        Object.entries(invocation.env ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      ),
    ),
  );
  const redactionTokens = [...new Set([...planValues.substring, ...compiled.redactionTokens])];
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isSome(redaction)) {
    yield* redaction.value.registerValues(redactionTokens);
  }

  const events = yield* Effect.serviceOption(EventService);
  const usesContainer = requiresProvider(compiled.normalized);
  // Retained scratches exec only; ordinary tooling may start idle body or bracket targets.
  const prepareContainerStep = inlineScratch
    ? undefined
    : yield* prepareToolingContainerStep(
        { plan, root: plan.root, app: target?.app ?? userAppRef(plan), landofile: loadedLandofile },
        {
          tool: options.name,
          key: toolingLookupKey,
          authored: authoredTaskNames.has(toolingLookupKey),
          shape: client.task,
        },
        {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.confirmParkedStart === undefined
            ? {}
            : { confirmParkedStart: options.confirmParkedStart }),
        },
      );
  const run = withLiveToolingTree(
    withToolingOutput(
      runBracketedInvocations({
        plan,
        tool: options.name,
        lookupKey: toolingLookupKey,
        bracketService: compiled.bracketService,
        invocations,
        authorizeHost: compiled.authorizeHost,
        requiresProvider: usesContainer,
        ...(prepareContainerStep === undefined ? {} : { prepareContainerStep }),
        redactionTokens,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    ),
    Option.getOrUndefined(events),
    options.name,
  );
  const result = yield* inlineScratch ? run.pipe(Effect.provideService(InlineScratchInvocation, plan)) : run;
  const inputRedactor = createRedactor("secrets", { values: compiled.redactionTokens });

  return {
    tool: result.tool,
    service: String(result.service),
    exitCode: result.exitCode,
    ...(result.stdout === undefined
      ? {}
      : {
          stdout:
            compiled.redactionTokens.length === 0 ? result.stdout : inputRedactor.redactString(result.stdout),
        }),
    ...(result.stderr === undefined
      ? {}
      : {
          stderr:
            compiled.redactionTokens.length === 0 ? result.stderr : inputRedactor.redactString(result.stderr),
        }),
    ...(result.started === undefined ? {} : { started: result.started }),
    ...(result.parked === undefined ? {} : { parked: result.parked }),
    redactionTokens,
  };
});
