import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { SshAgentUnavailableError } from "@lando/sdk/errors";
import type { AppId } from "@lando/sdk/schema";
import { EventService, type SshService } from "@lando/sdk/services";
import { makeTaskTree, runWithTaskTree } from "@lando/sdk/task-progress";
import { type Context, Duration, Effect, Option } from "effect";
import { probeSshAgent } from "../subsystems/ssh-agent/agent-probe.ts";
import type { AgentRelayUpstream } from "../subsystems/ssh-agent/relay.ts";
import {
  SSH_SIDECAR_READINESS_POLICY,
  awaitRuntimeSshAgent,
  runtimeSshAgentCheck,
  sidecarSocketCheck,
} from "../subsystems/ssh-agent/session.ts";
import { startSshSidecarTreeId } from "./start-progress.ts";

export const sidecarSocketReachable = (upstream: AgentRelayUpstream) =>
  Effect.tryPromise({
    try: () => probeSshAgent(upstream, { timeoutMs: 2_000 }),
    catch: (cause) => cause,
  }).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

export const startSshSidecar = Effect.fnUntraced(function* (
  input: { readonly appId: AppId; readonly appName?: string },
  ssh: Context.Service.Shape<typeof SshService>,
  delivery:
    | AgentRelayUpstream
    | { readonly _tag: "volume"; readonly volume: string }
    | Effect.Effect<
        AgentRelayUpstream | { readonly _tag: "volume"; readonly volume: string },
        SshAgentUnavailableError
      >,
) {
  const events = yield* EventService;
  return yield* runWithTaskTree(
    makeTaskTree(events, {
      parentId: startSshSidecarTreeId(input.appId),
      label: `SSH agent sidecar ${input.appName ?? input.appId}`,
      children: [{ id: "start", label: "Start SSH agent sidecar" }],
      prefixChildIds: true,
    }),
    (tree) =>
      Effect.gen(function* () {
        yield* tree.startTask("start");
        yield* ssh.setup({ force: false }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const redaction = yield* Effect.serviceOption(RedactionService);
              const redactor = Option.isSome(redaction)
                ? yield* redaction.value.forProfile("secrets", { sourceEnv: process.env })
                : createStandaloneRedactor("secrets", { sourceEnv: process.env });
              return yield* Effect.fail(
                new SshAgentUnavailableError({
                  mode: "sidecar",
                  reason: "sidecar-not-running",
                  message: redactor.redactString(error.message),
                  remediation:
                    "Fix the cause, then run `lando restart`. `lando global:logs --service ssh-agent` shows the sidecar's output.",
                }),
              );
            }),
          ),
        );
        const upstream = Effect.isEffect(delivery) ? yield* delivery : delivery;
        if (
          Effect.isEffect(delivery) &&
          upstream._tag === "unix" &&
          (yield* sidecarSocketReachable(upstream))
        ) {
          yield* tree.completeTask("start");
          return upstream;
        }
        const { state, detail } = yield* awaitRuntimeSshAgent(
          upstream._tag === "volume" ? runtimeSshAgentCheck : sidecarSocketCheck(upstream),
        );
        if (state !== "ready")
          return yield* Effect.fail(
            new SshAgentUnavailableError({
              mode: "sidecar",
              reason: "sidecar-not-running",
              ...(detail === undefined ? {} : { detail }),
              message:
                (state === "stopped"
                  ? "The SSH agent sidecar stopped before its agent answered."
                  : `The SSH agent sidecar started, but its agent did not answer within ${Duration.toSeconds(SSH_SIDECAR_READINESS_POLICY.timeout)} seconds.`) +
                (detail === undefined ? "" : ` Last probe failure: ${detail}`),
              remediation:
                "Run `lando global:logs --service ssh-agent` to see why, fix the cause, then run `lando restart`.",
            }),
          );
        yield* tree.completeTask("start");
        return Effect.isEffect(delivery) && upstream._tag === "volume" ? yield* delivery : upstream;
      }),
    {
      success: () => "SSH agent sidecar ready",
      failure: "SSH agent sidecar unavailable",
      interrupt: "SSH agent sidecar interrupted",
    },
  );
});
