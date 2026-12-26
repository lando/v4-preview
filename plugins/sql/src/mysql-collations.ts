import type { MysqlFamily } from "@lando/sdk/database-creds";

/**
 * How a replacement relates to the collation it replaces. `alias`: MariaDB 11.4.5 and later map the
 * MySQL name to the MariaDB one, although the two Unicode versions still order and match some
 * characters differently. `approximation`: no server pairs the two; they share accent and case rules,
 * and more characters, or trailing spaces, can sort or compare differently.
 */
export type CollationBasis = "alias" | "approximation";

type Replacement = { readonly name: string; readonly basis: CollationBasis };

/** The languages both servers sort by rules of their own, by MySQL's code and MariaDB's name. */
const LANGUAGES = {
  cs: "czech",
  da: "danish",
  de_pb: "german2",
  eo: "esperanto",
  es: "spanish",
  es_trad: "spanish2",
  et: "estonian",
  hr: "croatian",
  hu: "hungarian",
  is: "icelandic",
  la: "roman",
  lt: "lithuanian",
  lv: "latvian",
  pl: "polish",
  ro: "romanian",
  sk: "slovak",
  sl: "slovenian",
  sv: "swedish",
  tr: "turkish",
  vi: "vietnamese",
} as const;

const languageReplacements = Object.entries(LANGUAGES).flatMap(([code, language]) =>
  ["ai_ci", "as_cs"].flatMap((strength): ReadonlyArray<[string, ReadonlyArray<Replacement>]> => {
    const mysql = `utf8mb4_${code}_0900_${strength}`;
    const mariadb = `utf8mb4_uca1400_${language}_nopad_${strength}`;
    const padded = `utf8mb4_uca1400_${language}_${strength}`;
    return [
      [mysql, [{ name: mariadb, basis: "alias" }]],
      [mariadb, [{ name: mysql, basis: "alias" }]],
      [padded, [{ name: mysql, basis: "approximation" }]],
    ];
  }),
);

/**
 * What an import may write in place of a collation the target server lacks, best first. MySQL names
 * to MariaDB follow MariaDB's own aliases (MDEV-35256), and the way back is their inverse. Every
 * other name has no replacement, because any choice would change how the data compares:
 * MySQL's Japanese and Chinese collations have no counterpart in MariaDB, and MariaDB's Persian and
 * Sinhala ones have none in MySQL.
 *
 * MySQL has no PAD SPACE collation of the same Unicode age. Its `0900` ones are NO PAD, so values that
 * differ only in trailing spaces become distinct, which never breaks a unique key. They keep far more
 * characters apart than the PAD SPACE `unicode_520` ones, and `0900_ai_ci` is MySQL's default, which
 * procedure parameters and `CONVERT ... USING` get and which a column has to match.
 */
const REPLACEMENTS: Readonly<Record<string, ReadonlyArray<Replacement>>> = {
  utf8mb4_0900_ai_ci: [
    { name: "utf8mb4_uca1400_nopad_ai_ci", basis: "alias" },
    // MariaDB before 10.10 has no UCA 14.0.0; both of these are NO PAD.
    { name: "utf8mb4_unicode_520_nopad_ci", basis: "approximation" },
  ],
  utf8mb4_0900_as_ci: [{ name: "utf8mb4_uca1400_nopad_as_ci", basis: "alias" }],
  utf8mb4_0900_as_cs: [{ name: "utf8mb4_uca1400_nopad_as_cs", basis: "alias" }],
  utf8mb4_0900_bin: [{ name: "utf8mb4_nopad_bin", basis: "alias" }],
  utf8mb4_uca1400_nopad_ai_ci: [{ name: "utf8mb4_0900_ai_ci", basis: "alias" }],
  utf8mb4_uca1400_nopad_as_ci: [{ name: "utf8mb4_0900_as_ci", basis: "alias" }],
  utf8mb4_uca1400_nopad_as_cs: [{ name: "utf8mb4_0900_as_cs", basis: "alias" }],
  utf8mb4_nopad_bin: [{ name: "utf8mb4_0900_bin", basis: "alias" }],
  utf8mb4_uca1400_ai_ci: [
    { name: "utf8mb4_0900_ai_ci", basis: "approximation" },
    // MariaDB before 10.10.
    { name: "utf8mb4_unicode_520_ci", basis: "approximation" },
  ],
  utf8mb4_uca1400_as_ci: [{ name: "utf8mb4_0900_as_ci", basis: "approximation" }],
  utf8mb4_uca1400_as_cs: [{ name: "utf8mb4_0900_as_cs", basis: "approximation" }],
  ...Object.fromEntries(languageReplacements),
};

/** MySQL's own collations: the same list in every release from 8.0 to 9.7. */
const MYSQL_ONLY = new RegExp(
  `^utf8mb4_(?:0900_(?:ai_ci|as_ci|as_cs|bin)|(?:${Object.keys(LANGUAGES).join("|")}|bg|bs|gl|mn_cyrl|nb|nn|ru|sr_latn)_0900_(?:ai_ci|as_cs)|zh_0900_as_cs|ja_0900_as_cs(?:_ks)?)$`,
  "u",
);
/** MariaDB's own collations: UCA 14.0.0, the same list in every release since 10.10, and older NO PAD ones. */
const MARIADB_ONLY = new RegExp(
  `^(?:(?:utf8|utf8mb3|utf8mb4|ucs2|utf16|utf32)_)?uca1400_(?:(?:${Object.values(LANGUAGES).join("|")}|persian|sinhala)_)?(?:nopad_)?a[is]_c[is]$|^[a-z0-9]+_(?:[a-z0-9_]+_)?nopad_(?:ci|bin)$`,
  "u",
);

/** Whether the newest long-term release of a product is known to have a collation. */
export const isKnownCollation = (dialect: MysqlFamily, name: string): boolean =>
  dialect === "mysql"
    ? MYSQL_ONLY.test(name)
    : MARIADB_ONLY.test(name) ||
      // MariaDB 11.4.5 and later accept these as aliases.
      (MYSQL_ONLY.test(name) && REPLACEMENTS[name]?.some(({ basis }) => basis === "alias") === true);

/** What the target server said about itself, read once before the dump is opened. */
export type MysqlServer = {
  readonly dialect: MysqlFamily;
  /** Major * 10000 + minor * 100 + patch, the number version comments compare against. */
  readonly version: number;
  readonly sqlMode: string;
  readonly clientCharset: string;
  /** The collation names each character set accepts, both as in `canonicalCharset`. */
  readonly collations: ReadonlyMap<string, ReadonlySet<string>>;
};

/** One tab-separated result: a `server` row, then a `collation` row per character set and name. */
export const MYSQL_SERVER_QUERY =
  "SELECT 'server', VERSION(), @@SESSION.sql_mode, @@SESSION.character_set_client; " +
  // MariaDB 10.10 and later accept `uca1400_ai_ci` where the character set is known. They list that
  // name, and the full name in a column of its own.
  "SELECT 'collation', COLLATION_NAME, CHARACTER_SET_NAME /*M!101001 , FULL_COLLATION_NAME */ " +
  "FROM information_schema.COLLATION_CHARACTER_SET_APPLICABILITY";

/** Every MySQL and MariaDB release has these, so a list without them is not a collation list. */
const UNIVERSAL_COLLATIONS = [
  ["utf8mb4", "utf8mb4_general_ci"],
  ["utf8mb4", "utf8mb4_bin"],
  ["latin1", "latin1_swedish_ci"],
] as const;

/** `utf8` and `utf8mb3` name one character set; servers accept both spellings and list only one. */
export const canonicalCharset = (charset: string): string => (charset === "utf8" ? "utf8mb3" : charset);
const canonicalCollation = (name: string): string => name.replace(/^utf8_/u, "utf8mb3_");

/**
 * Reads the answer to `MYSQL_SERVER_QUERY`. Anything unexpected returns `undefined`: a list that
 * cannot be read says nothing about which names are missing.
 */
export const parseMysqlServer = (stdout: string): MysqlServer | undefined => {
  // The client ends every row, so an answer without a final line end is not the whole list.
  if (!stdout.endsWith("\n")) return undefined;
  const [header = "", ...rows] = stdout.trimEnd().split(/\r?\n/u);
  const [tag, versionText = "", sqlMode, clientCharset, ...extra] = header.split("\t");
  const version = /^(\d+)\.(\d+)\.(\d+)(?!\d)/u.exec(versionText);
  if (tag !== "server" || version === null || sqlMode === undefined || extra.length > 0) return undefined;
  if (clientCharset === undefined) return undefined;
  const collations = new Map<string, Set<string>>();
  for (const row of rows) {
    const [kind, ...values] = row.toLowerCase().split("\t");
    if (kind !== "collation" || values.length < 2 || values.length > 3) return undefined;
    if (!values.every((value) => /^[a-z0-9_]+$/u.test(value))) return undefined;
    const [name = "", charset = "", fullName = name] = values;
    const names = collations.get(canonicalCharset(charset)) ?? new Set();
    names.add(canonicalCollation(name)).add(canonicalCollation(fullName));
    collations.set(canonicalCharset(charset), names);
  }
  if (!UNIVERSAL_COLLATIONS.every(([charset, name]) => collations.get(charset)?.has(name))) return undefined;
  return {
    dialect: /mariadb/iu.test(versionText) ? "mariadb" : "mysql",
    version: Number(version[1]) * 10_000 + Number(version[2]) * 100 + Number(version[3]),
    sqlMode,
    clientCharset: clientCharset.toLowerCase(),
    collations,
  };
};

/** Only such a name can be judged. */
const collationName = /^[a-z0-9_]{1,64}$/u;

export type CollationVerdict =
  /** The server has it, or only the server can tell what the name means there. */
  | { readonly _tag: "keep" }
  | { readonly _tag: "replace"; readonly name: string; readonly basis: CollationBasis }
  | { readonly _tag: "missing" };

const KEEP: CollationVerdict = { _tag: "keep" };

/**
 * Judges a lower-case collation name, for the character set written beside it if there is one. A
 * name for some other character set is a mistake the server reports.
 */
export const judgeCollation = (
  server: MysqlServer,
  name: string,
  explicitCharset: string | undefined,
): CollationVerdict => {
  if (!collationName.test(name)) return KEEP;
  const canonical = canonicalCollation(name);
  const prefix = canonical.split("_", 1)[0] ?? "";
  const owner = server.collations.has(prefix) && prefix !== canonical ? prefix : undefined;
  const charset = explicitCharset ?? owner;
  const names = charset === undefined ? undefined : server.collations.get(charset);
  if (names === undefined || (owner !== undefined && owner !== charset)) return KEEP;
  if ([...server.collations.values()].some((listed) => listed.has(canonical))) return KEEP;
  const fullName = owner === undefined ? `${charset}_${canonical}` : canonical;
  const replacement = REPLACEMENTS[fullName]?.find((candidate) => names.has(candidate.name));
  return replacement === undefined ? { _tag: "missing" } : { _tag: "replace", ...replacement };
};
