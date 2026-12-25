import { writeApproval } from "@lando/landofile/approval-text";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { AppPlanBase, GlobalConfig, LandofileShape, ServicePlan } from "@lando/sdk/schema";
import { ConfigService, LandofileService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { type ResolvedAppTarget, loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { requireProjectExposure } from "../project-approval/exposure.ts";
import { agentDetail } from "../project-approval/exposure-text.ts";

type AgentLandofile = Pick<LandofileShape, "sshAgent" | "gpgAgent">;

interface StartAgentIntentConfig<Extension, Intent, Error> {
  readonly label: "SSH" | "GPG";
  readonly agent: "ssh" | "gpg";
  readonly usesHost: (intent: Intent) => boolean;
  readonly error: new (fields: {
    readonly message: string;
    readonly stage: "broker";
    readonly remediation: string;
    readonly cause: unknown;
  }) => Error;
  readonly eligibleServices: (plan: AppPlanBase) => readonly ServicePlan[];
  readonly planExtension: (plan: AppPlanBase) => Extension | undefined;
  readonly fallbackLandofile: (extension: Extension) => AgentLandofile;
  readonly resolveIntent: (input: {
    readonly landofile: AgentLandofile;
    readonly globalConfig: GlobalConfig | undefined;
  }) => Intent;
}

export const resolveStartAgentIntent = <Extension, Intent extends { readonly socket?: string }, Error>(
  config: StartAgentIntentConfig<Extension, Intent, Error>,
) =>
  Effect.fnUntraced(function* (target: ResolvedAppTarget) {
    const { plan, app: ref } = target;
    const global = yield* Effect.serviceOption(ConfigService);
    const landofiles = yield* Effect.serviceOption(LandofileService);
    const eligible = ref.kind !== "global" && config.eligibleServices(plan).length > 0;
    const agentLandofile =
      target.landofile ??
      (eligible && Option.isSome(landofiles)
        ? yield* loadUserLandofileAt(landofiles.value, target.root).pipe(
            mapFailures((cause) =>
              cause._tag === "HostApprovalRequiredError"
                ? cause
                : new config.error({
                    message: `Unable to resolve the current ${config.label} agent configuration.`,
                    stage: "broker",
                    remediation: "Fix the app Landofile and retry lando start.",
                    cause,
                  }),
            ),
          )
        : undefined);
    const extension = agentLandofile === undefined ? config.planExtension(plan) : undefined;
    const globalConfig = Option.isSome(global) && eligible ? yield* global.value.load : undefined;
    const intent = config.resolveIntent({
      landofile:
        agentLandofile?.document ?? (extension === undefined ? {} : config.fallbackLandofile(extension)),
      globalConfig,
    });
    const authorize = yield* requireProjectExposure;
    if (!eligible || !config.usesHost(intent)) return intent;
    const refused = () =>
      new HostApprovalRequiredError({
        appRoot: target.root,
        items: [
          writeApproval({
            kind: "agent-forwarding",
            file: plan.metadata.source,
            path: [`${config.agent}Agent`],
            describe: (text) =>
              agentDetail(
                text,
                config.agent,
                config.eligibleServices(plan).map(({ name }) => name),
                intent.socket,
              ),
          }),
        ],
        message: `Lando could not verify project approval for the ${config.label} host agent.`,
        remediation: "Review the project agent configuration and run `lando app:trust`.",
      });
    if (authorize !== undefined && agentLandofile !== undefined) {
      yield* authorize({
        agent: config.agent,
        landofile: agentLandofile,
        plan,
        ...(globalConfig === undefined ? {} : { globalConfig }),
      }).pipe(Effect.catchTag("LandofileValidationError", () => Effect.fail(refused())));
    } else if (agentLandofile !== undefined || extension !== undefined) {
      return yield* refused();
    }
    return intent;
  });
