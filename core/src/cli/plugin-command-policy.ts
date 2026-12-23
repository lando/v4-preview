import type { ExecutableCommandFlagSpec, ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { CommandContribution } from "@lando/sdk/schema";
import { type DestructivePolicy, confirmationFacts, destructivePolicyOf } from "./destructive-policy";

export interface PluginCommandPolicy {
  readonly policy: DestructivePolicy | undefined;
  /** The declared flags, plus the `yes` Lando supplies when the policy is answered by it. */
  readonly flags: ExecutableCommandSpec["flags"];
  readonly issues: ReadonlyArray<string>;
  /** Replaces the general remediation when the module declares what only the manifest may. */
  readonly remediation?: string;
}

const suppliedYesFlag: ExecutableCommandFlagSpec = {
  type: "boolean",
  description: "Skip the confirmation prompt.",
  default: false,
};

/** The manifest is the only source of a plugin command's policy; the module only declares flags. */
export const resolvePluginCommandPolicy = (
  spec: Pick<ExecutableCommandSpec, "flags">,
  descriptor: Pick<CommandContribution, "id" | "destructive">,
): PluginCommandPolicy => {
  const policy = destructivePolicyOf(descriptor.destructive);
  if ("destructive" in spec) {
    return {
      policy,
      flags: spec.flags,
      issues: ["destructive belongs in the plugin manifest, not the command module"],
      remediation:
        descriptor.destructive === undefined
          ? `Remove \`destructive\` from the command module and add \`"destructive": true\` to the ${descriptor.id} entry under landoPlugin.contributes.commands in package.json.`
          : `Remove \`destructive\` from the command module; the ${descriptor.id} entry under landoPlugin.contributes.commands in package.json already declares it.`,
    };
  }
  if (policy === undefined) return { policy, flags: spec.flags, issues: [] };
  const { asks, flag } = confirmationFacts(policy);
  if (asks !== "never")
    return { policy, flags: { ...spec.flags, yes: spec.flags?.yes ?? suppliedYesFlag }, issues: [] };
  return {
    policy,
    flags: spec.flags,
    issues:
      spec.flags?.[flag]?.type === "boolean"
        ? []
        : [`destructive.acknowledgeWith names ${flag}, which is not a boolean flag of the command`],
  };
};
