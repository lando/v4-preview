import type { ToolingInputDeclaration } from "@lando/sdk/schema";

import type { CommandClaim, OwnerPolicy } from "./command-tokens";
import { flagDefinitionsByToken } from "./flag-tokens";
import { LANDO_FLAGS, RESERVED_OUTPUT_SPELLINGS, landoControlRole } from "./lando-flags";

/**
 * What a command's argv claims, independent of where its owner came from.
 *
 * These helpers must not import the command registry or the owner resolver:
 * generated tables and code generators import the plugin/flag definitions
 * before either exists.
 */

export const NO_CLAIMS = (): CommandClaim | undefined => undefined;

export const nonePolicy = (reservedOutput: boolean): OwnerPolicy => ({
  tail: "none",
  claims: NO_CLAIMS,
  reservedOutput: reservedOutput ? RESERVED_OUTPUT_SPELLINGS : [],
});

export interface SpecPolicyShape {
  readonly id: string;
  readonly strict?: boolean;
  readonly args?: Readonly<Record<string, unknown>>;
}

/** A non-strict command declaring a `command` arg owns its tail, like `exec`. */
export const specTailKind = (spec: SpecPolicyShape | undefined): "none" | "command" =>
  spec !== undefined && spec.strict === false && spec.args?.command !== undefined ? "command" : "none";

/** The tail kind for a built-in or plugin spec: `bun`/`x` own every token after their name. */
export const specTailFor = (spec: SpecPolicyShape | undefined): "none" | "command" | "all" =>
  spec !== undefined && (spec.id === "meta:bun" || spec.id === "meta:x") ? "all" : specTailKind(spec);

/** The flags a built-in or plugin spec declares. Attached-only options have no adjacent value slot. */
const specFlagClaims = (
  definitions: Readonly<Record<string, unknown>>,
  positionalService: boolean,
): OwnerPolicy["claims"] => {
  const byToken = flagDefinitionsByToken(definitions);
  return (token, next) => {
    const equalsIndex = token.indexOf("=");
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    const definition = byToken.get(name);
    if (definition === undefined) return undefined;
    return {
      takesNext:
        equalsIndex === -1 && !definition.boolean && definition.attachedValue === undefined && next !== "--",
      ...(positionalService && definition.name === "service" ? { selectsService: true } : {}),
    };
  };
};

const toolingFlagFor = (
  token: string,
  flags: ToolingInputDeclaration["flags"],
): ToolingInputDeclaration["flags"][number] | undefined => {
  if (token === "-" || token === "--" || !token.startsWith("-")) return undefined;
  const long = token.startsWith("--");
  const option = token.slice(long ? 2 : 1);
  const equalsIndex = option.indexOf("=");
  const key = equalsIndex === -1 ? option : option.slice(0, equalsIndex);
  return flags.find((flag) => (long ? flag.name === key : flag.alias === key));
};

/**
 * Tooling tasks and scripts: a declared spelling owns its token and, when it
 * takes a value, the adjacent one. A declared `help` flag or `h` alias owns
 * both help spellings; Lando's version spellings are always the task's.
 */
const toolingFlagClaims = (declaration: ToolingInputDeclaration | undefined): OwnerPolicy["claims"] => {
  const flags = declaration?.flags ?? [];
  const declaresHelp = flags.some((flag) => flag.name === "help" || flag.alias === "h");
  return (token, next) => {
    const declared = toolingFlagFor(token, flags);
    if (declared !== undefined) {
      if (declared.boolean || token.includes("=")) return { takesNext: false };
      return { takesNext: next !== "--" };
    }
    const control = landoControlRole(token);
    if (control === "version" || (control === "help" && declaresHelp))
      return { takesNext: false, standaloneOnly: true };
    return undefined;
  };
};

/** Tooling tasks and scripts: disabled owns nothing, wrapper owns everything, the rest claim declared flags. */
export const toolingPolicy = (
  declaration: ToolingInputDeclaration | undefined,
  mode: { readonly disabled?: true; readonly wrapper?: true } = {},
): OwnerPolicy => {
  if (mode.disabled === true) return { tail: "none", claims: NO_CLAIMS, reservedOutput: [] };
  if (mode.wrapper === true) return { tail: "all", claims: NO_CLAIMS, reservedOutput: [] };
  return {
    tail: "none",
    claims: toolingFlagClaims(declaration),
    reservedOutput: [],
    ...((declaration?.flags.length ?? 0) + (declaration?.args.length ?? 0) > 0
      ? { expandShortOptions: true as const }
      : {}),
  };
};

/**
 * The owner policy for a built-in or plugin spec. `meta:bun` and `meta:x` own
 * every token after their name; other specs decide by tail kind.
 */
export const specOwnerPolicy = (
  spec: SpecPolicyShape,
  definitions: Readonly<Record<string, unknown>>,
): OwnerPolicy => {
  const tail = specTailFor(spec);
  const positionalService = spec.id === "app:exec";
  return {
    tail,
    expandShortOptions: true,
    ...(positionalService ? { positionalService: true } : {}),
    claims: tail === "all" ? NO_CLAIMS : specFlagClaims(definitions, positionalService),
    reservedOutput: RESERVED_OUTPUT_SPELLINGS,
  };
};

/** The Lando spellings a command reads itself after its name, in table order. */
export const commandOwnedLandoFlags = (policy: OwnerPolicy): ReadonlyArray<string> => {
  const reserved = new Set(policy.reservedOutput);
  return LANDO_FLAGS.filter(
    (flag) => !reserved.has(flag.spelling) && policy.claims(flag.spelling, undefined) !== undefined,
  ).map((flag) => flag.spelling);
};

export interface LandoFlagsDescriptor {
  readonly afterName: "until-separator" | "command-tail" | "none";
  readonly commandOwned: ReadonlyArray<string>;
}

/** The machine-help placement of Lando's flags for one command policy. */
export const landoFlagsForPolicy = (policy: OwnerPolicy): LandoFlagsDescriptor => ({
  afterName: policy.tail === "none" ? "until-separator" : policy.tail === "command" ? "command-tail" : "none",
  commandOwned: [...commandOwnedLandoFlags(policy)],
});
