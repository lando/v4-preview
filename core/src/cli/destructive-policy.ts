import type { CommandContribution, DestructivePolicy } from "@lando/sdk/schema";

export type { DestructivePolicy };

/** When a caller should expect a question, and the flag that answers or unlocks it. */
export interface CommandConfirmationFacts {
  readonly asks: "always" | "when-needed" | "mcp-only" | "never";
  readonly flag: string;
}

/** The policy a manifest declares: `true` asks before every run, `false` records a reviewed command. */
export const destructivePolicyOf = (
  declared: CommandContribution["destructive"],
): DestructivePolicy | undefined => {
  if (declared === undefined || declared === false) return undefined;
  return declared === true ? "always" : declared;
};

export const confirmationFacts = (policy: DestructivePolicy): CommandConfirmationFacts =>
  typeof policy === "string"
    ? { asks: policy, flag: "yes" }
    : { asks: "never", flag: policy.acknowledgeWith };

/** One sentence for help and the command reference. */
export const destructiveNotice = (policy: DestructivePolicy): string => {
  if (typeof policy !== "string")
    return `Destructive. Never asks; pass --${policy.acknowledgeWith} to approve what it would otherwise refuse or only report.`;
  switch (policy) {
    case "always":
      return "Destructive. Asks before it runs; pass --yes to skip the question.";
    case "when-needed":
      return "Destructive. Asks when it finds something to delete or overwrite; pass --yes to skip the question.";
    case "mcp-only":
      return "Destructive. Runs without asking.";
    default:
      return policy satisfies never;
  }
};

/** The `destructive` and `confirmation` fields of a JSON help target. */
export const destructiveHelpFields = (
  policy: DestructivePolicy | undefined,
): { readonly destructive: boolean; readonly confirmation?: CommandConfirmationFacts } =>
  policy === undefined
    ? { destructive: false }
    : { destructive: true, confirmation: confirmationFacts(policy) };
