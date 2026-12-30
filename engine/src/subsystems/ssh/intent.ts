import type { AppPlanBase, GlobalConfig, LandofileShape } from "@lando/sdk/schema";
import { Option, Schema, SchemaTransformation } from "effect";

export const SSH_AGENT_PLAN_EXTENSION_KEY = "@lando/core/ssh-agent";

// Applied plans of running apps already record managed mode as "sidecar", so the persisted value stays.
const SshAgentPlanMode = Schema.Literals(["sidecar", "host"]).pipe(
  Schema.decodeTo(
    Schema.Literals(["managed", "host"]),
    SchemaTransformation.transform({
      decode: (mode) => (mode === "sidecar" ? "managed" : mode),
      encode: (mode) => (mode === "managed" ? "sidecar" : mode),
    }),
  ),
);
export const SshAgentPlanExtension = Schema.Struct({ mode: SshAgentPlanMode });
export type SshAgentPlanExtension = typeof SshAgentPlanExtension.Encoded;
export type SshAgentIntent = typeof SshAgentPlanExtension.Type & { readonly socket?: string };

export const resolveSshAgentIntent = (input: {
  readonly landofile: Pick<LandofileShape, "sshAgent">;
  readonly globalConfig?: Pick<GlobalConfig, "sshAgent"> | undefined;
}): SshAgentIntent => {
  const mode = input.landofile.sshAgent?.mode ?? input.globalConfig?.sshAgent?.mode ?? "managed";
  const socket = input.landofile.sshAgent?.socket ?? input.globalConfig?.sshAgent?.socket;
  return { mode, ...(socket === undefined ? {} : { socket }) };
};

export const sshAgentExtensionForIntent = (intent: SshAgentIntent): SshAgentPlanExtension =>
  Schema.encodeSync(SshAgentPlanExtension)({ mode: intent.mode });

export const sshAgentPlanExtension = (
  plan: Pick<AppPlanBase, "extensions">,
): Pick<SshAgentIntent, "mode"> | undefined =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(SshAgentPlanExtension)(plan.extensions[SSH_AGENT_PLAN_EXTENSION_KEY]),
  );
