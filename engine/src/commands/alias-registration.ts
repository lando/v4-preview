import { closestKeys } from "@lando/sdk/schema";
import { type CommandAliasPolicy, mergeCommandAliasPolicies } from "./alias-policy.ts";
import { type BuiltInCommandFacts, type ToolingCommandClaim, resolveCommandNamespace } from "./ownership.ts";
import { commandNamespaceHeads, reservedToolingNameOwner } from "./reserved-tokens.ts";
import { type UnmovableAliasRule, unmovableAliasFindings } from "./unmovable-aliases.ts";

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
      /** What holds the alias: a canonical id, a reserved built-in name, a fixed alias, or a dispatcher token. */
      readonly holder: CustomAliasHolder;
    }
  | {
      readonly kind: "custom-target";
      readonly layer: AliasBindingLayer;
      readonly alias: string;
      readonly target: string;
      readonly closeMatches: ReadonlyArray<string>;
    };

export type CustomAliasHolder = "canonical" | UnmovableAliasRule | "token";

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
        case "fixed":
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
  const globalCustom = new Set(policy?.globalCustom ?? []);
  const layerOf = (alias: string): AliasBindingLayer => (globalCustom.has(alias) ? "global" : "app");
  // No policy moves a reserved name or a fixed alias, so a binding of one is refused even while
  // `enabled: false` leaves every other binding inert.
  const unmovable = unmovableAliasFindings({ custom: policy?.custom ?? {} }, builtIns);
  for (const { token, rule, owner } of unmovable)
    findings.push({
      kind: "custom-alias",
      layer: layerOf(token),
      alias: token,
      reservedFor: owner,
      holder: rule,
    });
  const unbindable = new Set(unmovable.map((entry) => entry.token));
  const customs = Object.entries(policy?.custom ?? {});
  if (policy?.enabled === false) return findings;
  const canonicalIds = [...builtIns.ids, ...tooling.map((claim) => claim.id), ...pluginIds];
  // A global binding may run only built-in and plugin commands: app tasks differ from app to app.
  const globalTargetIds = [...builtIns.ids, ...pluginIds];
  const heads = commandNamespaceHeads(builtIns);
  const builtInAliases = new Set(builtIns.aliases.map(([alias]) => alias));
  for (const [alias, target] of customs) {
    if (unbindable.has(alias)) continue;
    const layer = layerOf(alias);
    const targetIds = layer === "global" ? globalTargetIds : canonicalIds;
    const head = alias.split(":", 1)[0] ?? alias;
    if (canonicalIds.includes(alias))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: alias, holder: "canonical" });
    else if (alias === "help" || alias.startsWith("-"))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: alias, holder: "token" });
    else if (heads.has(head) && !builtInAliases.has(alias))
      findings.push({ kind: "custom-alias", layer, alias, reservedFor: head, holder: "token" });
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
