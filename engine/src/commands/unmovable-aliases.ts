import type { BuiltInCommandFacts } from "./ownership.ts";
import { fixedAliasOwner, reservedToolingNameOwner } from "./reserved-tokens.ts";

/**
 * Why no `commandAliases` setting moves a token: `reserved-alias` for a reserved built-in name (`run`,
 * `scratch`, `scratch:*`, `global:*`, `init`, `create`), `fixed-alias` for the short name of an `app:` built-in
 * (`start` for `app:start`).
 */
export type UnmovableAliasRule = "reserved-alias" | "fixed-alias";

/** A `commandAliases` entry that names a token no alias setting moves. */
export interface UnmovableAliasEntry {
  readonly path:
    | readonly ["commandAliases", "custom", string]
    | readonly ["commandAliases", "excludes", number];
  readonly token: string;
  readonly rule: UnmovableAliasRule;
  /** The built-in the token always runs. */
  readonly owner: string;
}

export interface UnmovableAliasFinding extends UnmovableAliasEntry {
  readonly message: string;
  readonly remediation: string;
}

/** The rule and built-in that keep `token` out of every alias policy, when one does. */
export const unmovableAliasOwner = (
  builtIns: Pick<BuiltInCommandFacts, "aliases">,
  token: string,
): Pick<UnmovableAliasEntry, "rule" | "owner"> | undefined => {
  const reserved = reservedToolingNameOwner(token);
  if (reserved !== undefined) return { rule: "reserved-alias", owner: reserved };
  const fixed = fixedAliasOwner(builtIns, token);
  return fixed === undefined ? undefined : { rule: "fixed-alias", owner: fixed };
};

/** How to get what a `commandAliases` entry naming a fixed alias asked for, after removing it. */
const fixedAliasRemediation = (owner: string, removal: string): string =>
  `${removal} To add steps around ${owner}, use events; to run something else, give it another name, such as a tooling task that wraps ${owner}.`;

/** The message and remediation for one entry; `escapeText` makes authored text safe for diagnostics. */
export const describeUnmovableAlias = (
  entry: UnmovableAliasEntry,
  escapeText: (text: string) => string = (text) => text,
): Pick<UnmovableAliasFinding, "message" | "remediation"> => {
  const [token, owner] = [escapeText(entry.token), escapeText(entry.owner)];
  const [setting, refusal, removal] =
    entry.path[1] === "custom"
      ? ["commandAliases.custom", "remap", `Remove commandAliases.custom.${token}`]
      : ["commandAliases.excludes", "disable", `Remove ${token} from commandAliases.excludes`];
  switch (entry.rule) {
    case "reserved-alias":
      return {
        message: `Top-level alias ${token} belongs to the built-in ${owner} command, so ${setting} can't ${refusal} it.`,
        remediation: `${removal}; no commandAliases setting remaps or disables ${token}.`,
      };
    case "fixed-alias":
      return {
        message: `lando ${token} always runs ${owner}, so ${setting} can't ${refusal} it.`,
        remediation: fixedAliasRemediation(owner, `${removal}.`),
      };
    default:
      return entry.rule satisfies never;
  }
};

/**
 * Every entry in one policy layer that names a token no alias setting moves: `custom` keys, then
 * `excludes` entries. Each is refused even under `enabled: false`.
 */
export const unmovableAliasFindings = (
  policy:
    | { readonly custom?: Readonly<Record<string, string>>; readonly excludes?: ReadonlyArray<string> }
    | undefined,
  builtIns: Pick<BuiltInCommandFacts, "aliases">,
): ReadonlyArray<UnmovableAliasFinding> => {
  const entries: UnmovableAliasEntry[] = [
    ...Object.keys(policy?.custom ?? {}).flatMap((token): UnmovableAliasEntry[] => {
      const held = unmovableAliasOwner(builtIns, token);
      return held === undefined ? [] : [{ path: ["commandAliases", "custom", token], token, ...held }];
    }),
    ...(policy?.excludes ?? []).flatMap((token, index): UnmovableAliasEntry[] => {
      const held = unmovableAliasOwner(builtIns, token);
      return held === undefined ? [] : [{ path: ["commandAliases", "excludes", index], token, ...held }];
    }),
  ];
  return entries.map((entry) => ({ ...entry, ...describeUnmovableAlias(entry) }));
};
