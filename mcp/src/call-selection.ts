/**
 * Per-call owner selection for a retained MCP session.
 *
 * A call leases the generation of its effective directory before admission, then selects the
 * single owner every later stage uses: authorization against that owner's provenance, the
 * advertised-contract check, and execution in that generation's services. A missing owner is an
 * input error on `appPath`; a selected owner that failed to load keeps its own tagged error.
 */
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { type OperationDiscovery, withAppDiscovery } from "@lando/landofile/operation-discovery";
import { failureOutcomeFromCause, normalizeDefect } from "@lando/sdk/command-result";
import { McpToolInputError, type McpToolNotAllowedError } from "@lando/sdk/errors";
import { CommandStop, type CommandStopShape, HostEnvironment, RuntimeCwd } from "@lando/sdk/services";
import { Cause, Context, Effect, Scope, type Semaphore } from "effect";

import type { McpAppGeneration, McpAppGenerationsShape, McpGenerationCommand } from "./apps";
import {
  type McpAllowPolicy,
  type McpOwnershipFacts,
  isMcpEntryAuthorized,
  isMcpIdAuthorizable,
  isMcpToolingAuthorized,
  selectMcpOwners,
} from "./catalog";
import type { McpDispatchDeps, McpToolSelection } from "./dispatch";
import { mcpToolNotAllowedError } from "./dispatch-outcome";
import { makeNestedExecute } from "./execute";
import type { McpCommandExecutorShape } from "./port";
import type { makeStreamFrameSink } from "./progress";
import type { McpRuntimeConfigShape } from "./service";
import type { McpToolPublication, makeSessionCatalog } from "./session-catalog";

export interface McpCallTarget {
  readonly toolId: string;
  /** Effective directory: `appPath` resolved against the session directory. */
  readonly cwd: string;
  /** The session directory captured at startup; never derived from a call's `appPath`. */
  readonly sessionCwd: string;
  readonly hostEnvironment: Readonly<Record<string, string | undefined>>;
  /** True when the call named an app explicitly. */
  readonly explicit: boolean;
  /** Contracts advertised when the call arrived. */
  readonly advertised: ReadonlySet<string>;
  readonly scope: Scope.Scope;
  readonly prompt: Context.Service.Shape<typeof ConfirmationPrompt>;
  /** Requested once the client closes stdin, so calls that run until stopped return their result. */
  readonly stop: CommandStopShape;
  readonly output: ReturnType<typeof makeStreamFrameSink>;
  readonly published: (appPath: string, publication: McpToolPublication) => void;
}

export interface McpCallSelectionDeps {
  readonly apps: McpAppGenerationsShape;
  readonly toolingCatalog?: McpRuntimeConfigShape["toolingCatalog"];
  readonly catalog: Effect.Success<ReturnType<typeof makeSessionCatalog>>;
  readonly policy: McpAllowPolicy;
  readonly deps: Pick<McpDispatchDeps, "effective" | "allowlistSource">;
  readonly executor: McpCommandExecutorShape;
  readonly permits: Semaphore.Semaphore;
}

/** The generation's owner of `toolId`, unless a built-in id or alias or an indexed task holds the id. */
const pluginOwner = (
  generation: McpAppGeneration,
  toolId: string,
  ownership: McpOwnershipFacts,
): McpGenerationCommand | undefined => {
  const owner = generation.commands.get(toolId);
  return owner !== undefined &&
    selectMcpOwners([{ kind: "command", spec: { id: toolId }, plugin: owner }], ownership).length === 1
    ? owner
    : undefined;
};

export const selectCallOwner = Effect.fnUntraced(function* (
  session: McpCallSelectionDeps,
  call: McpCallTarget,
): Effect.fn.Return<McpToolSelection, McpToolInputError | McpToolNotAllowedError, OperationDiscovery> {
  const { toolId } = call;
  // No owner of a denied or never-allowed id can run, so its app is never built.
  // Owners follow the dispatch precedence for canonical ids, exactly as tools/list does.
  const initial = session.catalog.owners();
  const knownOwner = initial.sessionOwner(toolId);
  let authorizable: boolean;
  switch (knownOwner?.kind) {
    case "tooling":
      authorizable = isMcpToolingAuthorized(session.policy, toolId);
      break;
    case "command":
    case undefined:
      authorizable = isMcpIdAuthorizable(session.policy, toolId);
      break;
    default:
      return knownOwner satisfies never;
  }
  if (!authorizable) return yield* Effect.fail(mcpToolNotAllowedError(toolId, session.deps));
  const appNeutral =
    knownOwner?.kind === "command" &&
    knownOwner.plugin === undefined &&
    knownOwner.spec.appIndependent === true
      ? session.apps.appNeutral
      : undefined;
  const lease: Effect.Effect<
    {
      readonly generation: McpAppGeneration;
      readonly owners: typeof initial;
      readonly publication: McpToolPublication | undefined;
    },
    unknown,
    OperationDiscovery
  > =
    appNeutral === undefined
      ? session.catalog.refresh(
          Effect.gen(function* () {
            const read =
              knownOwner?.kind === "tooling" || (knownOwner === undefined && toolId.startsWith("app:"))
                ? session.toolingCatalog
                : undefined;
            // Release the session lease before acquiring a different app: a shared
            // plugin reload may need to drain the other generation.
            const sessionTooling =
              read !== undefined && call.cwd !== call.sessionCwd
                ? yield* Effect.scoped(
                    withAppDiscovery(
                      call.sessionCwd,
                      Effect.flatMap(session.apps.acquire(call.sessionCwd), (session) =>
                        Effect.map(read(session), (tooling) => ({ session, tooling })),
                      ),
                    ),
                  )
                : undefined;
            const generation = yield* Scope.provide(session.apps.acquire(call.cwd), call.scope);
            if (read === undefined) return { generation };
            return { generation, ...(sessionTooling ?? { tooling: yield* read(generation) }) };
          }),
        )
      : Effect.map(Scope.provide(appNeutral(call.cwd), call.scope), (generation) => ({
          generation,
          owners: initial,
          publication: undefined,
        }));
  const leased = yield* Effect.exit(lease);

  if (leased._tag === "Failure") {
    if (Cause.hasInterruptsOnly(leased.cause)) return yield* Effect.interrupt;
    return {
      _tag: "OwnerFailed",
      commandId: toolId,
      outcome: failureOutcomeFromCause(leased.cause, normalizeDefect),
    };
  }
  const { generation, publication, owners } = leased.value;
  if (publication !== undefined) call.published(generation.key, publication);
  const { ownership } = owners;
  const sessionOwner = owners.sessionOwner(toolId);
  const owner =
    sessionOwner === undefined
      ? pluginOwner(generation, toolId, ownership)
      : { _tag: "Eligible" as const, entry: sessionOwner };
  if (owner === undefined)
    return yield* new McpToolInputError({
      toolId,
      path: "appPath",
      message: `Tool ${toolId} is unavailable in the selected app (${generation.key}).`,
      remediation: `Pass an appPath whose app provides ${toolId}, or call a tool the selected app provides.`,
    });
  if (owner._tag === "Unauthorized") return yield* Effect.fail(mcpToolNotAllowedError(toolId, session.deps));
  if (owner._tag === "Failed") {
    if (owner.owner === undefined || !isMcpEntryAuthorized(session.policy, owner.owner))
      return yield* Effect.fail(mcpToolNotAllowedError(toolId, session.deps));
    return {
      _tag: "OwnerFailed",
      commandId: owner.commandId,
      outcome: failureOutcomeFromCause(Cause.fail(owner.error), normalizeDefect),
    };
  }
  const entry = owner.entry;
  if (!isMcpEntryAuthorized(session.policy, entry))
    return yield* Effect.fail(mcpToolNotAllowedError(toolId, session.deps));
  if (!call.advertised.has(session.catalog.signatureOf(entry, generation.key)))
    return yield* new McpToolInputError({
      toolId,
      path: "appPath",
      message: `The selected app's ${toolId} contract was not advertised when this call arrived.`,
      remediation: "List tools again (tools/list) to read the updated contract, then retry the call.",
    });
  const callContext = Context.add(
    Context.add(generation.context, RuntimeCwd, call.cwd),
    HostEnvironment,
    call.hostEnvironment,
  );
  const nested = makeNestedExecute(
    Context.add(Context.add(callContext, ConfirmationPrompt, call.prompt), CommandStop, call.stop),
    { ...call.output, sessionCwd: call.sessionCwd },
    session.executor,
  );
  return {
    _tag: "Selected",
    entry,
    execute: (selected, runInput) =>
      session.permits.withPermits(1)(
        nested(selected, call.explicit ? { ...runInput, appPath: call.cwd } : runInput),
      ),
  };
});
