import type { CommandAliasPolicy, Spelling } from "@lando/engine/commands/ownership";

export type HelpAliasPolicy = CommandAliasPolicy;

export type TypeableName = {
  readonly primary: string;
  readonly extras: ReadonlyArray<string>;
};

/**
 * Help names for the spellings that reach a command, in display order: `custom` bindings, declared
 * aliases, a task's own name when shown, and the canonical id last. Flag spellings never print.
 */
export const commandNames = (
  canonicalId: string,
  spellings: ReadonlyArray<Spelling>,
  options: { readonly taskName: boolean },
): TypeableName => {
  const tokens = [
    ...new Set(
      spellings
        .filter(
          (spelling) =>
            spelling.token !== canonicalId &&
            !spelling.token.startsWith("-") &&
            // A colon name still routes, but help advertises a nested task by its id.
            (spelling.kind !== "name" || (options.taskName && !spelling.token.includes(":"))),
        )
        .map((spelling) => spelling.token),
    ),
    ...(spellings.some((spelling) => spelling.kind === "canonical") ? [canonicalId] : []),
  ];
  const [primary = canonicalId, ...extras] = tokens;
  return { primary, extras };
};

/** Help names for a command whose reaching aliases are already known. */
export const typeableName = (input: {
  readonly canonicalId: string;
  readonly builtInAliases: ReadonlyArray<string>;
}): TypeableName =>
  commandNames(
    input.canonicalId,
    [
      { token: input.canonicalId, kind: "canonical" },
      ...input.builtInAliases.map((token) => ({ token, kind: "alias" as const })),
    ],
    { taskName: false },
  );
