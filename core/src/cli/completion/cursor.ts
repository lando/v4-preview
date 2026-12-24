import { type OwnerPolicy, splitCommandTokens } from "../invocation-parse";
import { type LandoFlagSpelling, matchLandoFlag } from "../lando-flags";

/**
 * Stand-ins for the word at the cursor. Dispatch's readers place them as they would any complete
 * word, so no truncated word is mistaken for a finished flag or command. NUL cannot occur in argv.
 */
export const CURSOR_WORD = "\0cursor";
export const CURSOR_OPTION = "--\0cursor";

/** What the word at the cursor is to the command that owns it. */
export type CursorSlot =
  /** The word is an option, and flags are still read here. */
  | { readonly kind: "option"; readonly used: ReadonlySet<string> }
  | { readonly kind: "lando-value"; readonly flag: LandoFlagSpelling }
  | { readonly kind: "flag-value"; readonly token: string }
  | { readonly kind: "positional"; readonly before: readonly string[] }
  /** The word belongs to a command line Lando passes on; `first` when it could still name a service. */
  | { readonly kind: "tail"; readonly first: boolean };

const flagSpelling = (token: string): string => token.split("=", 1)[0] ?? token;

interface Lead {
  readonly used: ReadonlySet<string>;
  readonly positionals: readonly string[];
  /** The flag whose value the cursor is. */
  readonly valueFlag?: string;
}

const readLead = (tokens: readonly string[], policy: OwnerPolicy): Lead => {
  const used = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "-" || !token.startsWith("-")) {
      if (token !== CURSOR_WORD) positionals.push(token);
      continue;
    }
    const next = tokens[index + 1];
    if (token !== CURSOR_OPTION) used.add(flagSpelling(token));
    if (policy.claims(token, next)?.takesNext !== true) continue;
    if (next === CURSOR_WORD || next === CURSOR_OPTION) return { used, positionals, valueFlag: token };
    index += 1;
  }
  return { used, positionals };
};

const optionSlot = (used: ReadonlySet<string>, other: readonly string[]): CursorSlot => ({
  kind: "option",
  used: new Set([...used, ...other.map(flagSpelling)]),
});

/**
 * Place the cursor among the words after a command's name. `region` ends with a cursor stand-in, and
 * `services` are the names `exec` may take as its first word.
 */
export const locateCursor = (
  region: readonly string[],
  policy: OwnerPolicy,
  services: readonly string[],
): CursorSlot => {
  const cursor = region.at(-1) === CURSOR_OPTION ? CURSOR_OPTION : CURSOR_WORD;
  if (policy.positionalService === true && !region.includes("--")) {
    // The reader needs a later `--` to accept a leading service; before one is typed, a known name will do.
    const words = cursor === CURSOR_OPTION ? region.slice(0, -1) : region;
    const proven = splitCommandTokens([...words, "--"], policy);
    const lead = readLead(proven.command.argv.slice(0, proven.command.tailStart), policy);
    const isServiceLed = lead.positionals.length === 1 && services.includes(lead.positionals[0] ?? "");
    if (isServiceLed && cursor === CURSOR_OPTION)
      // The first word already names the service, and dispatch refuses to read a second one.
      return optionSlot(lead.used, [...proven.globals, ...proven.controls, "--service"]);
    if (isServiceLed && lead.valueFlag !== undefined) return { kind: "flag-value", token: lead.valueFlag };
  }

  const { command, globals, controls, consent = [] } = splitCommandTokens(region, policy);
  const landoValue = globals.indexOf(cursor);
  if (landoValue > 0) {
    const flag = matchLandoFlag(globals[landoValue - 1] ?? "", cursor)?.flag.spelling;
    if (flag !== undefined) return { kind: "lando-value", flag };
  }
  const position = command.argv.lastIndexOf(cursor);
  const lead = readLead(command.argv.slice(0, command.tailStart), policy);
  if (position >= command.tailStart) {
    if (policy.tail === "none")
      return {
        kind: "positional",
        before: [...lead.positionals, ...command.argv.slice(command.tailStart + 1, position)],
      };
    const first =
      policy.positionalService === true && position === command.tailStart && !lead.used.has("--service");
    return { kind: "tail", first };
  }
  if (lead.valueFlag !== undefined) return { kind: "flag-value", token: lead.valueFlag };
  return cursor === CURSOR_OPTION
    ? optionSlot(lead.used, [...globals, ...controls, ...consent])
    : { kind: "positional", before: lead.positionals };
};
