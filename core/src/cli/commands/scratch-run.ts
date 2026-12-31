import { withAgentContextEnv } from "@lando/engine/config/agent-env";
import { resolveAgentEnvForwardAllowlist } from "@lando/engine/config/agent-env-policy";
import { execServiceCommand } from "@lando/engine/operations/exec";
import { UnobservedServiceExit } from "@lando/engine/operations/exec-stream-drain";
import {
  acquireScratchAppWithPlan,
  detachScratchApp,
  readScratchLandofile,
} from "@lando/engine/scratch-app/service";
import { resolveScopedHostEnv } from "@lando/engine/services/host-execution-context";
import { RedactionService } from "@lando/redaction/service";
import { isStdioRendererIO } from "@lando/renderer/io";
import { writeDiagnosticLine } from "@lando/renderer/output";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppPlacementError,
  type DebuggerHostUnavailableError,
  type LandofileVersionConstraintError,
  ScratchAppError,
  type ScratchAppNotFoundError,
  ScratchRunTargetError,
  ScratchSourceUnresolvedError,
} from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import {
  type ConfigService,
  type FileSystem,
  type ProviderError,
  RuntimeProviderRegistry,
  type ScratchAppService,
  type StateStore,
  StreamFrameSink,
} from "@lando/sdk/services";
import { Context, Effect, Option, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { finishCommandProgress } from "../command-progress";
import { withInheritedStdinRawMode } from "../exec-host-io";
import type { ScratchRunOptions } from "./scratch-run-input";

export { type ScratchRunOptions, scratchRunOptionsFromInput } from "./scratch-run-input";

export const DEFAULT_SCRATCH_RUN_RECIPE = "toolbox";

export interface ScratchRunResult {
  readonly scratchId: string;
  readonly service: string;
  readonly command: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly kept: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly redactionTokens?: ReadonlyArray<string>;
}

export const ScratchRunResultSchema = Schema.Struct({
  scratchId: Schema.String,
  service: Schema.String,
  command: Schema.Array(Schema.String),
  exitCode: Schema.Number,
  kept: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
});

export type ScratchRunError =
  | import("@lando/sdk/errors").RouteUrlBindingError
  | ProviderError
  | AppPlacementError
  | ScratchSourceUnresolvedError
  | ScratchAppError
  | ScratchAppNotFoundError
  | ScratchRunTargetError
  | DebuggerHostUnavailableError
  | LandofileVersionConstraintError;

export type ScratchRunServices =
  | import("@lando/sdk/services").EnvironmentValueResolver
  | ScratchAppService
  | ConfigService
  | FileSystem
  | StateStore
  | RuntimeProviderRegistry;

export interface ScratchRunDeps {
  readonly acquireWithPlan: typeof acquireScratchAppWithPlan;
  readonly detach: (id: string) => Effect.Effect<void, ScratchAppError | ScratchAppNotFoundError, StateStore>;
  readonly readLandofile: typeof readScratchLandofile;
}

export const defaultScratchRunDeps: ScratchRunDeps = {
  acquireWithPlan: acquireScratchAppWithPlan,
  detach: detachScratchApp,
  readLandofile: readScratchLandofile,
};

// Forwarded agent markers are identity flags, not secrets; only long values are registered.
const MIN_REDACTION_TOKEN_LENGTH = 8;

const redactionTokensFromEnv = (env: Readonly<Record<string, string>> | undefined): ReadonlyArray<string> =>
  Object.values(env ?? {}).filter((value) => value.trim().length >= MIN_REDACTION_TOKEN_LENGTH);

export const scratchRunRedactionTokens = (result: ScratchRunResult): ReadonlyArray<string> =>
  result.redactionTokens ?? [];

const usageError = (message: string): ScratchAppError =>
  new ScratchAppError({
    message,
    operation: "run",
    remediation: "Pass the tool command after `--`, e.g. `lando run -- composer install`.",
  });

const resolveRunService = (
  requested: string | undefined,
  plan: AppPlanBase,
): Effect.Effect<ServicePlan, ScratchRunTargetError> => {
  const available = Object.keys(plan.services).sort();
  if (requested !== undefined && requested.length > 0) {
    const match = Object.values(plan.services).find((service) => String(service.name) === requested);
    if (match !== undefined) return Effect.succeed(match);
    return Effect.fail(
      new ScratchRunTargetError({
        message: `Service ${requested} is not defined by this recipe (available: ${available.join(", ")}).`,
        service: requested,
        available,
        remediation: `Pass --service with one of: ${available.join(", ")}.`,
      }),
    );
  }
  const target = plan.primaryService === undefined ? undefined : plan.services[plan.primaryService];
  if (target !== undefined) return Effect.succeed(target);
  return Effect.fail(
    new ScratchRunTargetError({
      message:
        available.length === 0
          ? "The resolved recipe defines no services to run the command in."
          : "The resolved recipe has no default service to run the command in.",
      service: "",
      available,
      remediation:
        available.length === 0
          ? "Use --from with a recipe that defines at least one service."
          : `Pass --service with one of: ${available.join(", ")}.`,
    }),
  );
};

export const scratchRun = Effect.fn("ScratchRun.run")(function* (
  options: ScratchRunOptions,
  deps: ScratchRunDeps = defaultScratchRunDeps,
): Effect.fn.Return<ScratchRunResult, ScratchRunError, ScratchRunServices> {
  if (options.command.length === 0) {
    return yield* Effect.fail(usageError("apps:scratch:run requires a command to run."));
  }
  const registry = yield* RuntimeProviderRegistry;
  // Only the requested tool owns the live stream. Acquisition and release can both run noisy hooks.
  const sink = yield* Effect.serviceOption(StreamFrameSink);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { handle, plan } = yield* deps
        .acquireWithPlan({
          source: { kind: "recipe", ref: options.from ?? DEFAULT_SCRATCH_RUN_RECIPE },
          isolate: options.mount ? "cwd" : "baked",
          detached: false,
          ...(Object.keys(options.answers).length === 0 ? {} : { answers: options.answers }),
          ...(options.recipeTsConsent === undefined ? {} : { recipeTsConsent: options.recipeTsConsent }),
          ...(options.nonInteractive === undefined ? {} : { nonInteractive: options.nonInteractive }),
        })
        .pipe(
          mapFailures((cause) =>
            cause instanceof ScratchSourceUnresolvedError
              ? new ScratchSourceUnresolvedError({
                  message: cause.message,
                  source: cause.source,
                  attempts: cause.attempts,
                  remediation: `Check --from or try \`lando scratch:run --from ${DEFAULT_SCRATCH_RUN_RECIPE} -- pwd\`.`,
                })
              : cause,
          ),
        );
      const service = yield* resolveRunService(options.service, plan);
      const provider = yield* registry.select(plan).pipe(
        mapFailures(
          (cause) =>
            new ScratchAppError({
              message: `Unable to select a provider for scratch app ${handle.id}.`,
              operation: "run",
              cause,
              remediation:
                "Run `lando doctor` and ensure a runtime provider is installed before `lando run`.",
            }),
        ),
      );
      const landofile = yield* deps.readLandofile(handle.id);
      const invocation = yield* CliInvocation;
      const sourceEnv = (yield* resolveScopedHostEnv()) ?? invocation.env;
      const allowlist = yield* resolveAgentEnvForwardAllowlist(landofile.agentEnv, sourceEnv);
      const env = withAgentContextEnv(undefined, sourceEnv, {
        allowlist,
        lowerThanEnv: service.environment,
      });
      // Chunks stream before the result exists, so forwarded values must reach sinks already built.
      const redaction = yield* Effect.serviceOption(RedactionService);
      if (Option.isSome(redaction)) yield* redaction.value.registerValues(redactionTokensFromEnv(env));
      const cliTextOutput = options.hostIo === "cli" && options.machineFormat !== true;
      if (cliTextOutput) yield* finishCommandProgress();
      const execute = execServiceCommand(
        {
          provider,
          target: { app: plan.id, service: service.name, plan },
          service,
          options: { ...options, ...(env === undefined ? {} : { env }) },
        },
        sink,
      ).pipe(
        mapFailures(
          (cause) =>
            new ScratchAppError({
              message: `Unable to complete the command in scratch app ${handle.id}.`,
              operation: "run",
              cause,
              remediation:
                cause instanceof UnobservedServiceExit
                  ? cause.remediation
                  : "Fix the command failure inside the scratch app, then rerun `lando run -- <command>`.",
            }),
        ),
      );
      const result = yield* options.hostIo === "cli" &&
      options.tty === true &&
      isStdioRendererIO(invocation.io)
        ? withInheritedStdinRawMode(true, execute)
        : execute;
      if (options.keep) {
        yield* deps.detach(handle.id);
        if (cliTextOutput) yield* writeDiagnosticLine(`kept: ${handle.id}`);
      }
      return {
        scratchId: handle.id,
        service: String(service.name),
        command: options.command,
        exitCode: result.exitCode,
        kept: options.keep,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        redactionTokens: redactionTokensFromEnv(env),
      } satisfies ScratchRunResult;
    }),
  ).pipe(
    Effect.updateContext((context: Context.Context<ScratchRunServices>) =>
      Context.omit(StreamFrameSink)(context),
    ),
  );
});
