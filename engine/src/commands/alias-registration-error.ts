import { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import type { AliasRegistrationFinding } from "./alias-registration.ts";
import { describeUnmovableAlias } from "./unmovable-aliases.ts";

/** The tagged error a failed index rebuild reports for one finding. */
export const aliasRegistrationError = (
  finding: AliasRegistrationFinding,
  escapeText: (text: string) => string = (text) => text,
): CommandAliasConflictError | CommandAliasTargetError => {
  switch (finding.kind) {
    case "script": {
      const { scriptId, name, reservedFor, reason } = finding;
      const alias = reason === "built-in-command-id" ? scriptId : name;
      const [safeId, safeName, safeOwner] = [escapeText(scriptId), escapeText(name), escapeText(reservedFor)];
      // Only a built-in alias can be handed back; a canonical id or reserved token can't.
      const remediation =
        reason === "built-in-alias"
          ? `Rename the .bun.sh script that registers ${safeId}, map the name to it with commandAliases.custom.${safeName}: ${safeId}, or add ${safeName} to commandAliases.disabled so lando ${safeName} stops running ${safeOwner}.`
          : `Rename the .bun.sh script that registers ${safeId}. ${escapeText(alias)} belongs to Lando, so commandAliases can't free it.`;
      return new CommandAliasConflictError({
        message: `Script command ${safeId} conflicts with built-in command ${safeOwner}.`,
        alias,
        claimedBy: `script ${scriptId}`,
        reservedFor,
        remediation,
      });
    }
    case "custom-alias": {
      const { alias, reservedFor, holder } = finding;
      const safeAlias = escapeText(alias);
      const conflict = (message: string, remediation: string) =>
        new CommandAliasConflictError({
          message,
          alias,
          claimedBy: `commandAliases.custom.${alias}`,
          reservedFor,
          remediation,
        });
      switch (holder) {
        case "canonical":
          return conflict(
            `Top-level alias ${safeAlias} conflicts with canonical command id ${safeAlias}.`,
            `Rename commandAliases.custom.${safeAlias}; ${safeAlias} stays callable by its canonical id.`,
          );
        case "reserved-alias":
        case "fixed-alias": {
          const { message, remediation } = describeUnmovableAlias(
            { path: ["commandAliases", "custom", alias], token: alias, rule: holder, owner: reservedFor },
            escapeText,
          );
          return conflict(message, remediation);
        }
        case "token":
          return conflict(
            `Top-level alias ${safeAlias} conflicts with reserved command token ${safeAlias}.`,
            `Rename commandAliases.custom.${safeAlias}; ${safeAlias} remains reserved for canonical command routing.`,
          );
        default:
          return holder satisfies never;
      }
    }
    case "custom-target": {
      const { alias, target, closeMatches, layer } = finding;
      const [safeAlias, safeTarget] = [escapeText(alias), escapeText(target)];
      const suggestion =
        closeMatches.length === 0 ? "" : ` such as ${closeMatches.map(escapeText).join(", ")}`;
      switch (layer) {
        case "app":
          return new CommandAliasTargetError({
            message: `Top-level alias ${safeAlias} targets unknown canonical command ${safeTarget}.`,
            alias,
            target,
            closeMatches,
            remediation: `Choose a registered canonical command${suggestion} or add the target.`,
          });
        case "global":
          return new CommandAliasTargetError({
            message: `Global alias ${safeAlias} targets ${safeTarget}, which is not a built-in or plugin command.`,
            alias,
            target,
            closeMatches,
            remediation: `Change commandAliases.custom.${safeAlias} in your global config to a built-in or installed plugin command${suggestion}. A global alias can't run an app's tooling task; bind that alias in the app's Landofile commandAliases instead.`,
          });
        default:
          return layer satisfies never;
      }
    }
    default:
      return finding satisfies never;
  }
};
