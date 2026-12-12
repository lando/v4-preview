import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import type { CommandOwnerSource, TokenOwnership } from "@lando/engine/commands/ownership";
import { Schema } from "effect";

export const HelpTokenResolution = Schema.Struct({
  // Not `token`: the secret scanner masks any field whose name contains it.
  typed: Schema.String.annotate({ description: "The command token as typed." }),
  kind: Schema.Literals(["canonical", "alias", "custom", "name", "flag"]).annotate({
    description:
      "How the token reached the target: its canonical id, a declared alias, a commandAliases.custom binding, a tooling task's own name, or a built-in's flag spelling.",
  }),
  layer: Schema.optionalKey(Schema.Literals(["app", "global"])).annotate({
    description:
      "For a custom binding, the config layer that made it: the app's Landofile or the global config.",
  }),
  fixed: Schema.Boolean.annotate({
    description:
      "True when no commandAliases setting can move the token: a reserved name such as scratch, or the short name of an app: built-in such as start.",
  }),
}).annotate({
  identifier: "HelpTokenResolution",
  description: "What the typed token runs and why, from the same resolver dispatch uses.",
});
export type HelpTokenResolution = typeof HelpTokenResolution.Type;

/** The resolver's verdict on one typed token, as help reports it. */
export const tokenResolution = (
  token: string,
  ownership: Extract<TokenOwnership, { readonly kind: "command" }>,
  policy: CommandAliasPolicy | undefined,
): HelpTokenResolution => {
  switch (ownership.spelling) {
    case "canonical":
    case "alias":
    case "flag":
    case "name":
      return { typed: token, kind: ownership.spelling, fixed: false };
    case "reserved":
    case "fixed":
      return { typed: token, kind: "alias", fixed: true };
    case "custom":
      return customResolution(token, policy);
    default:
      return ownership.spelling satisfies never;
  }
};

/** A `commandAliases.custom` binding of `token`, from the layer that made it. */
export const customResolution = (
  token: string,
  policy: CommandAliasPolicy | undefined,
): HelpTokenResolution => ({
  typed: token,
  kind: "custom",
  layer: policy?.globalCustom?.includes(token) === true ? "global" : "app",
  fixed: false,
});

export const canonicalResolution = (commandId: string): HelpTokenResolution => ({
  typed: commandId,
  kind: "canonical",
  fixed: false,
});

/** One line saying what `lando <token>` runs and why; none for a canonical id, which says it itself. */
export const resolutionLine = (
  resolution: HelpTokenResolution,
  target: { readonly id: string; readonly source: CommandOwnerSource },
): string | undefined => {
  const { typed: token, kind, fixed } = resolution;
  if (fixed) return `lando ${token} always runs ${target.id}.`;
  const runs = (why: string) => `lando ${token} runs ${target.id} (${why}).`;
  switch (kind) {
    case "canonical":
      return undefined;
    case "alias":
      return runs(target.source === "plugin" ? "plugin alias" : "built-in alias");
    case "flag":
      return runs("built-in flag spelling");
    case "name":
      return runs("this app's tooling task");
    case "custom":
      return runs(
        resolution.layer === "global"
          ? "commandAliases.custom in your global config"
          : "commandAliases.custom in this app's Landofile",
      );
    default:
      return kind satisfies never;
  }
};
