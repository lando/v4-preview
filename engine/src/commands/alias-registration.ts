import { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { closestKeys } from "@lando/sdk/schema";
import { mergeCommandAliasPolicies } from "./alias-policy.ts";
import {
  type BuiltInCommandFacts,
  type CommandAliasPolicy,
  type ToolingCommandClaim,
  commandNamespaceHeads,
  reservedToolingNameOwner,
  resolveCommandNamespace,
} from "./ownership.ts";

/**
 * Why an app's command index cannot register: a `.bun.sh` script whose name Lando keeps, or a
 * `commandAliases.custom` binding that claims a reserved token or targets no command.
 */
export type AliasRegistrationFinding =
  | {
      readonly kind: "script";
      /** `built-in-command-id`: a built-in owns the script's id. `built-in-alias`: an active built-in alias takes its name. `reserved-token`: its name is `help` or a flag. */
      readonly reason: "built-in-command-id" | "built-in-alias" | "reserved-token";
      readonly scriptId: string;
      readonly name: string;
      readonly reservedFor: string;
    }
  | {
      readonly kind: "custom-alias";
      readonly layer: AliasBindingLayer;
      readonly alias: string;
      readonly reservedFor: string;
      readonly canonical: boolean;
    }
  | {
      readonly kind: "custom-target";
      readonly layer: AliasBindingLayer;
      readonly alias: string;
      readonly target: string;
      readonly closeMatches: ReadonlyArray<string>;
    };

/** The config layer a `custom` binding comes from: the app's Landofile or the global config. */
export type AliasBindingLayer = "app" | "global";

export interface AliasRegistrationInput {
  readonly builtIns: BuiltInCommandFacts;
  readonly policy: CommandAliasPolicy | undefined;
  readonly tooling: ReadonlyArray<ToolingCommandClaim>;
  readonly pluginIds: ReadonlyArray<string>;
}

const scriptFinding = (
  namespace: ReturnType<typeof resolveCommandNamespace>,
  script: ToolingCommandClaim,
): AliasRegistrationFinding | undefined => {
  const name = script.id.slice("app:".length);
  // A reserved tooling name breaks only its own script: invocation refuses it with a rename-only error.
  if (reservedToolingNameOwner(name) !== undefined) return undefined;
  const shadowedBy = namespace.command("tooling", script.id)?.shadowedBy;
  if (shadowedBy?.source === "built-in")
    return {
      kind: "script",
      reason: "built-in-command-id",
      scriptId: script.id,
      name,
      reservedFor: shadowedBy.id,
    };
  // Nested scripts claim no top-level name.
  if (name.includes(":")) return undefined;
  const bare = namespace.lookup(name);
  switch (bare.kind) {
    case "command":
      if (bare.owner.source !== "built-in") return undefined;
      switch (bare.spelling) {
        case "alias":
          return {
            kind: "script",
            reason: "built-in-alias",
            scriptId: script.id,
            name,
            reservedFor: bare.owner.id,
          };
        case "flag":
          return { kind: "script", reason: "reserved-token", scriptId: script.id, name, reservedFor: name };
        case "canonical":
        case "reserved":
        case "custom":
        case "name":
          return undefined;
        default:
          return bare.spelling satisfies never;
      }
    case "reserved":
      return bare.reason === "help" || bare.reason === "flag"
        ? { kind: "script", reason: "reserved-token", scriptId: script.id, name, reservedFor: name }
        : undefined;
    case "alias-disabled":
    case "unowned":
      return undefined;
    default:
      return bare satisfies never;
  }
};

/** Every registration problem in an app's commands under its effective alias policy, scripts first. */
export const aliasRegistrationFindings = (
  input: AliasRegistrationInput,
): ReadonlyArray<AliasRegistrationFinding> => {
  const { builtIns, policy, tooling, pluginIds } = input;
  const namespace = resolveCommandNamespace({
    builtIns,
    tooling,
    plugins: pluginIds.map((id) => ({ id, pluginName: "", provenance: "", aliases: [] })),
    policy,
  });
  const findings: AliasRegistrationFinding[] = tooling.flatMap((claim) => {
    if (claim.sourceKind !== "bun-script") return [];
    const finding = scriptFinding(namespace, claim);
    return finding === undefined ? [] : [finding];
  });
  if (policy?.enabled === false) return findings;
  const canonicalIds = [...builtIns.ids, ...tooling.map((claim) => claim.id), ...pluginIds];
  // A global binding may run only built-in and plugin commands: app tasks differ from app to app.
  const globalTargetIds = [...builtIns.ids, ...pluginIds];
  const globalCustom = new Set(policy?.globalCustom ?? []);
  const heads = commandNamespaceHeads(builtIns);
  const builtInAliases = new Set(builtIns.aliases.map(([alias]) => alias));
  for (const [alias, target] of Object.entries(policy?.custom ?? {})) {
    const layer: AliasBindingLayer = globalCustom.has(alias) ? "global" : "app";
    const targetIds = layer === "global" ? globalTargetIds : canonicalIds;
    const head = alias.split(":", 1)[0] ?? alias;
    const reservedOwner = reservedToolingNameOwner(alias);
    if (reservedOwner !== undefined)
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: reservedOwner, canonical: false });
    else if (canonicalIds.includes(alias))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: alias, canonical: true });
    else if (alias === "help" || alias.startsWith("-"))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: alias, canonical: false });
    else if (heads.has(head) && !builtInAliases.has(alias))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: head, canonical: false });
    else if (!targetIds.includes(target))
      findings.push({
        kind: "custom-target",
        layer,
        alias,
        target,
        closeMatches: closestKeys(target, targetIds, Number.POSITIVE_INFINITY, 3),
      });
  }
  return findings;
};

export interface LayeredAliasRegistrationInput extends Omit<AliasRegistrationInput, "policy"> {
  /** The app's own `commandAliases`, layered over `global`. */
  readonly app: CommandAliasPolicy | undefined;
  readonly global: CommandAliasPolicy | undefined;
  /** The token being routed: a global binding of that very alias refuses it. */
  readonly token?: string;
}

/**
 * The first finding that refuses, under the effective policy. App findings refuse every alias route and
 * every index rebuild. A global binding that no longer resolves (say its plugin was removed) refuses
 * only its own alias, so `lando config` and every other command stay usable to repair it.
 */
export const blockingAliasRegistrationFinding = (
  input: LayeredAliasRegistrationInput,
): AliasRegistrationFinding | undefined => {
  const { app, global, token, ...claims } = input;
  return aliasRegistrationFindings({ ...claims, policy: mergeCommandAliasPolicies(global, app) }).find(
    (finding) => finding.kind === "script" || finding.layer === "app" || finding.alias === token,
  );
};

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
      const safeAlias = escapeText(finding.alias);
      const reserved = reservedToolingNameOwner(finding.alias) !== undefined;
      const safeOwner = escapeText(finding.reservedFor);
      return new CommandAliasConflictError({
        message: finding.canonical
          ? `Top-level alias ${safeAlias} conflicts with canonical command id ${safeAlias}.`
          : reserved
            ? `Top-level alias ${safeAlias} belongs to the built-in ${safeOwner} command, so commandAliases.custom can't remap it.`
            : `Top-level alias ${safeAlias} conflicts with reserved command token ${safeAlias}.`,
        alias: finding.alias,
        claimedBy: `commandAliases.custom.${finding.alias}`,
        reservedFor: finding.reservedFor,
        remediation: finding.canonical
          ? `Rename commandAliases.custom.${safeAlias}; ${safeAlias} stays callable by its canonical id.`
          : reserved
            ? `Remove commandAliases.custom.${safeAlias}; no commandAliases setting remaps or disables ${safeAlias}.`
            : `Rename commandAliases.custom.${safeAlias}; ${safeAlias} remains reserved for canonical command routing.`,
      });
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
