import type { Reader } from "./readers.ts";

/**
 * Every place an accepting Lando reader is known to read the same text differently from
 * Bun.YAML. Each entry is a recorded gap, not an endorsement; turning one into a located
 * error removes its entry and the expectations that cite it.
 */
export const YAML_DIFFERENCES = {
  emptyValue: "An empty value reads as {} after a key and '' in a flow item; YAML 1.2 reads null.",
  emptyDocument: "A document with no content reads as an empty mapping in Lando; YAML 1.2 reads null.",
  colonComment: "`key:#comment` is an empty Lando value; YAML 1.2 reads `key:#comment` as one plain scalar.",
  nullSpelling: "Plain ~, Null, and NULL are text in Lando; YAML 1.2 reads null.",
  boolSpelling: "Plain True, TRUE, False, and FALSE are text in Lando; YAML 1.2 reads booleans.",
  numberSpelling:
    "Only -?digits(.digits)? is a Lando number; YAML 1.2 also reads +1, .5, 1., 1e3, 0x1F, 0o17, .inf, and .nan.",
  verbatimKey:
    "Lando keeps a plain key's spelling; YAML resolves it first, so `007:` is the key 7 and `~:` is null.",
  unicodeSpace:
    "Lando trims and separates on Unicode spaces such as NBSP; YAML 1.2 separates only on space and tab.",
  scopedKey: "The Landofile reads an unquoted `@scope/name` key; YAML 1.2 reserves a leading @.",
  jsonSurrogate:
    "config.yml decodes a [ or { value as JSON, which accepts an unpaired \\uD800 escape that YAML 1.2 rejects.",
  bunSignedRadix:
    "Bun.YAML reads -0x1F and +0o17 as numbers; the YAML 1.2 core schema signs only decimals, so Lando's text matches the spec.",
} as const;

export type YamlDifference = keyof typeof YAML_DIFFERENCES;

export const CONTEXTS = {
  "block value": (spelling: string) => `k: ${spelling}`,
  "sequence item": (spelling: string) => `k:\n  - ${spelling}`,
  "flow item": (spelling: string) => `k: [${spelling}]`,
  "mapping key": (spelling: string) => `${spelling}: v`,
} as const;

export type ScalarContext = keyof typeof CONTEXTS;

// YAML 1.2.2 section 10.3.2: core schema tag resolution for plain scalars.
const CORE_NULL = /^(?:~|null|Null|NULL)$/;
const CORE_BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/;
const CORE_NUMBER =
  /^(?:[-+]?\d+|0o[0-7]+|0x[\dA-Fa-f]+|[-+]?(?:\.\d+|\d+(?:\.\d*)?)(?:[eE][-+]?\d+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
// The documented Lando dialect types exactly these plain spellings.
const LANDO_TYPED = /^(?:null|true|false|-?\d+(?:\.\d+)?)$/;

const yamlTrim = (text: string): string => text.replace(/^[ \t]+|[ \t]+$/g, "");

// Over-approximates the plain nodes in a spelling: a recorded difference may excuse a
// mismatch it did not cause, never the reverse.
const plainNodes = (spelling: string): ReadonlyArray<string> =>
  spelling
    .replace(/(?:^|[ \t])#.*$/, "")
    .split(/[,[\]{}]|:(?=[ \t]|$)/)
    .map((node) => yamlTrim(node).replace(/^&\S*[ \t]*/, ""));

const someNode = (spelling: string, predicate: (node: string) => boolean): boolean =>
  plainNodes(spelling).some(predicate);

export const DIFFERENCE_APPLIES: Readonly<
  Record<YamlDifference, (context: ScalarContext, spelling: string) => boolean>
> = {
  emptyValue: (context, spelling) => context !== "mapping key" && someNode(spelling, (node) => node === ""),
  emptyDocument: (context, spelling) => context === "mapping key" && /^[ \t]*(?:#|$)/.test(spelling),
  colonComment: (_context, spelling) => spelling.includes(":#"),
  nullSpelling: (_context, spelling) =>
    someNode(spelling, (node) => CORE_NULL.test(node) && !LANDO_TYPED.test(node)),
  boolSpelling: (_context, spelling) =>
    someNode(spelling, (node) => CORE_BOOL.test(node) && !LANDO_TYPED.test(node)),
  numberSpelling: (_context, spelling) =>
    someNode(spelling, (node) => CORE_NUMBER.test(node) && !LANDO_TYPED.test(node)),
  verbatimKey: (context, spelling) =>
    context === "mapping key" &&
    [CORE_NULL, CORE_BOOL, CORE_NUMBER].some((pattern) => pattern.test(yamlTrim(spelling))),
  unicodeSpace: (_context, spelling) => /[^\S \t\r\n]/.test(spelling),
  scopedKey: (context, spelling) => context === "mapping key" && spelling.startsWith("@"),
  jsonSurrogate: (_context, spelling) => /\\u[dD][89a-fA-F]/.test(spelling),
  bunSignedRadix: (_context, spelling) => someNode(spelling, (node) => /^[-+]0[ox]/.test(node)),
};

/** The key of a `key: value` entry: the whole spelling for a mapping key, a leading entry in a sequence item. */
const entryKey = (context: ScalarContext, spelling: string): string | undefined => {
  if (context === "mapping key") return spelling;
  if (context !== "sequence item") return undefined;
  return /^((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|\S+?)):(?:[ \t]|$)/.exec(spelling)?.[1];
};

const keyOutside = (context: ScalarContext, spelling: string, grammar: RegExp): boolean => {
  const key = entryKey(context, spelling);
  return key !== undefined && !grammar.test(key);
};

/**
 * Reader-specific grammar. A reader a restriction covers may reject the spelling while the
 * others accept it, so it leaves the cross-reader agreement check; anything it does accept
 * is still compared with Bun.YAML.
 */
export const RESTRICTIONS: ReadonlyArray<{
  readonly readers: ReadonlyArray<Reader>;
  readonly reason: string;
  readonly applies: (context: ScalarContext, spelling: string) => boolean;
}> = [
  {
    readers: ["config"],
    reason: "config.yml reads a value that starts with [ or { as JSON, not as a YAML flow collection.",
    applies: (context, spelling) => context === "flow item" || /[[{]/.test(spelling),
  },
  {
    readers: ["config", "recipe"],
    reason: "Only the Landofile reads block scalars.",
    applies: (_context, spelling) => /^[ \t]*[|>]/.test(spelling) || /:[ \t]+[|>]/.test(spelling),
  },
  {
    readers: ["config", "recipe"],
    reason: "Only the Landofile reads YAML anchors and aliases.",
    applies: (_context, spelling) => spelling.includes("&"),
  },
  {
    readers: ["config"],
    reason: "config.yml keys are quoted or spelled with letters, digits, _, ., /, and -.",
    applies: (context, spelling) => keyOutside(context, spelling, /^(?:[\w./-]+|["'].*)$/),
  },
  {
    readers: ["recipe"],
    reason: "recipe.yml keys are bare identifiers: letters, digits, _, and -.",
    applies: (context, spelling) => keyOutside(context, spelling, /^[\w-]+$/),
  },
  {
    readers: ["recipe"],
    reason: "recipe.yml has no flow mappings, not even {}.",
    applies: (_context, spelling) => spelling.includes("{"),
  },
  {
    readers: ["landofile", "recipe"],
    reason: "The Landofile and recipe.yml refuse every tab character, even inside quotes.",
    applies: (_context, spelling) => spelling.includes("\t"),
  },
];
