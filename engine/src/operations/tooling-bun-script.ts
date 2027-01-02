import type { DiscoveredBunShellScript } from "@lando/landofile/bun-sh-discovery";
import { resolveBunShellScript } from "@lando/landofile/bun-sh-script";
import type { ToolingResult } from "@lando/sdk/app";
import {
  type ShellExecError,
  type ShellScriptOutsideRootError,
  ToolingCompileError,
  ToolingExecError,
} from "@lando/sdk/errors";
import type {
  AppPlanBase,
  Environment,
  ToolingInputRevision,
  ToolingInvocationInput,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, EventService, ShellRunner } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { reservedToolingNameOwner } from "../commands/reserved-tokens.ts";
import { requireUnmanagedShell } from "../execution/shell-receiver.ts";
import type { ApprovalGrant } from "../project-approval/authorize.ts";
import { reviewedInput } from "../project-approval/exposure.ts";
import { requirePlanGrants } from "../project-approval/plan-exposure.ts";
import { readApprovedProjectScript, stageApprovedProjectScript } from "../project-approval/scripts.ts";
import { planAppKind } from "../providers/app-placement.ts";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { validateHostShellScript } from "../services/host-shell-validation.ts";
import { resolveScriptPath, runHostScript } from "../services/host-tooling-engine.ts";
import { recoverToolingShellResult } from "../services/tooling-shell-result.ts";
import { resolveBunShellScriptEnv } from "./bun-script-env.ts";
import { EventInvocationSignal } from "./event-invocation.ts";
import { commandAliasConflictError } from "./reserved-aliases.ts";
import {
  type PreparedBunShellScript,
  bunShellScriptEnvironment,
  prepareBunShellScript,
  withBunShellScriptInputs,
} from "./tooling-bun-script-input.ts";
import type { ToolingConsent } from "./tooling-consent.ts";
import type { AskMissingToolingInput } from "./tooling-input-admission.ts";
import { withToolingOutput } from "./tooling-output.ts";
import { withLiveToolingTree } from "./tooling-progress.ts";

const HOST_SERVICE = ":host";

interface BunShellScriptOptions extends ToolingConsent {
  readonly expectedInputRevision?: ToolingInputRevision;
  readonly input?: ToolingInvocationInput;
  readonly askMissingInput?: AskMissingToolingInput;
  readonly cwd?: string;
  readonly env?: Environment;
  readonly hostIo?: "stdin" | "terminal";
  readonly signal?: AbortSignal;
  /** The caller's plan, so route-fact env values resolve without planning the app again. */
  readonly plan?: AppPlanBase;
}

const withRouteEnv = Effect.fnUntraced(function* (
  prepared: PreparedBunShellScript,
  appRoot: string,
  plan: AppPlanBase | undefined,
) {
  const routeEnv = yield* resolveBunShellScriptEnv({
    task: prepared.metadata,
    appRoot,
    plan,
  });
  return { ...prepared, routeEnv } satisfies PreparedBunShellScript;
});

/** Admits the script's inputs and rejects syntax Bun Shell cannot run, before any progress or side effect. */
const prepareHostScript = Effect.fnUntraced(function* (
  script: DiscoveredBunShellScript,
  appRoot: string,
  options: BunShellScriptOptions,
) {
  yield* requireUnmanagedShell(options.cwd ?? appRoot);
  const prepared = yield* prepareBunShellScript(script, options);
  const scriptPath = yield* resolveScriptPath(script.path, [appRoot]);
  yield* validateHostShellScript(script.id, scriptPath, prepared.redactionTokens);
  return prepared;
});

const executePreparedBunShellScript = Effect.fnUntraced(function* (
  prepared: PreparedBunShellScript,
  appRoot: string,
  options: BunShellScriptOptions,
) {
  const { script } = prepared;
  const plan = options.plan;
  const policy =
    plan === undefined || planAppKind(plan) !== "scratch"
      ? undefined
      : {
          scratch: reviewedInput(plan)?.scratch,
          require: (grant: ApprovalGrant) => requirePlanGrants(plan, [grant], "check"),
        };
  const staged = yield* stageApprovedProjectScript(
    appRoot,
    script.path,
    yield* readApprovedProjectScript(appRoot, script.path, script.relativePath, policy),
  );
  const signal = options.signal ?? (yield* EventInvocationSignal);
  const cwd = options.cwd ?? appRoot;
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const resolved = options.env === undefined ? {} : yield* session.resolveEnvironment(options.env);
  const env = bunShellScriptEnvironment(prepared, (yield* HostExecutionDefaults)?.env ?? process.env, {
    ...(prepared.routeEnv ?? {}),
    ...resolved,
  });
  const shell = yield* Effect.serviceOption(ShellRunner);
  if (Option.isNone(shell))
    return yield* Effect.fail(
      new ToolingCompileError({
        message: `ShellRunner is unavailable for script-backed tooling task ${script.id}.`,
        tool: script.id,
        remediation: "Provide the selected ShellRunner in the host tooling runtime.",
      }),
    );
  const result = yield* runHostScript(staged.staged, [staged.temp], {
    cwd,
    argv: prepared.argv,
    env,
    ...(options.hostIo === undefined ? {} : { hostIo: options.hostIo }),
    ...(signal === undefined ? {} : { signal }),
  }).pipe(
    Effect.provideService(ShellRunner, shell.value),
    recoverToolingShellResult<
      ShellExecError | ShellScriptOutsideRootError,
      ToolingExecError | ShellScriptOutsideRootError
    >((shellError) =>
      shellError._tag === "ShellScriptOutsideRootError"
        ? shellError
        : new ToolingExecError({
            message: `Script-backed tooling task ${script.id} failed: ${shellError.message}`,
            tool: script.id,
            remediation: shellError.remediation,
            cause: shellError,
          }),
    ),
  );
  return {
    tool: script.id,
    service: HOST_SERVICE,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  } satisfies ToolingResult;
}, Effect.scoped);

export const runBunShellScript = Effect.fnUntraced(function* (
  script: DiscoveredBunShellScript,
  appRoot: string,
  options: BunShellScriptOptions,
) {
  const scriptInputs = yield* prepareHostScript(script, appRoot, options);
  const prepared = yield* withRouteEnv(scriptInputs, appRoot, options.plan);
  return yield* withBunShellScriptInputs(prepared, executePreparedBunShellScript(prepared, appRoot, options));
});

export const runBunShellTooling = Effect.fn("AppOperation.bunShellTooling")(function* (
  options: ToolingConsent & {
    readonly name: string;
    readonly expectedInputRevision?: ToolingInputRevision;
    readonly input?: ToolingInvocationInput;
    readonly askMissingInput?: AskMissingToolingInput;
    readonly cwd?: string;
    readonly env?: Environment;
    readonly hostIo?: "stdin" | "terminal";
    readonly signal?: AbortSignal;
    readonly relativePath?: string;
    readonly plan?: AppPlanBase;
  },
  appRoot: string,
) {
  const script = yield* resolveBunShellScript(appRoot, options.name);
  if (script === undefined) return undefined;

  const toolingLookupKey = options.name.startsWith("app:") ? options.name.slice(4) : options.name;
  const reservedOwner = reservedToolingNameOwner(toolingLookupKey);
  if (reservedOwner !== undefined) {
    return yield* Effect.fail(
      commandAliasConflictError(toolingLookupKey, `script-backed tooling task ${script.id}`),
    );
  }

  const scriptInputs = yield* prepareHostScript(script, appRoot, options);
  const prepared = yield* withRouteEnv(scriptInputs, appRoot, options.plan);
  return yield* withBunShellScriptInputs(
    prepared,
    Effect.gen(function* () {
      const events = yield* Effect.serviceOption(EventService);
      return yield* withLiveToolingTree(
        withToolingOutput(executePreparedBunShellScript(prepared, appRoot, options)),
        Option.getOrUndefined(events),
        script.id,
      );
    }),
  );
});
