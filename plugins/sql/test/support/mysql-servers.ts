import { readFileSync } from "node:fs";

/**
 * Each MySQL collation name MariaDB accepts as an alias, with the collation it stands for there. Read
 * from `information_schema.COLLATIONS.COMMENT` on MariaDB 11.4.14; 11.8 lists the same.
 */
export const COLLATION_ALIASES = readFileSync(
  new URL("../fixtures/collation-aliases.tsv", import.meta.url),
  "utf8",
)
  .trimEnd()
  .split("\n")
  .map((line) => line.split("\t") as [mysql: string, mariadb: string]);

/**
 * Answers to `MYSQL_SERVER_QUERY` as the servers' own clients print them, cut to the collations tests
 * use. Captured from mysql:8.4.13 and mariadb 10.3.39, 10.11.20, and 11.4.14 images.
 */
const answer = (server: ReadonlyArray<string>, rows: ReadonlyArray<string>): string =>
  [
    ["server", ...server].join("\t"),
    ...rows.map((row) => `collation\t${row.replaceAll(" ", "\t")}`),
    "",
  ].join("\n");

const COMMON = ["latin1_swedish_ci latin1", "ascii_general_ci ascii", "gbk_chinese_ci gbk", "binary binary"];
/** MariaDB 10.10 and later add the full name as a third value. */
const withFullName = (rows: ReadonlyArray<string>) => rows.map((row) => `${row} ${row.split(" ")[0]}`);
const MARIADB_MODE =
  "STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION";

const MARIADB_UTF8MB4 = [
  "utf8mb4_general_ci utf8mb4",
  "utf8mb4_bin utf8mb4",
  "utf8mb4_unicode_ci utf8mb4",
  "utf8mb4_unicode_520_ci utf8mb4",
  "utf8mb4_unicode_520_nopad_ci utf8mb4",
  "utf8mb4_nopad_bin utf8mb4",
];
const MARIADB_UCA1400 = [
  "utf8mb4_uca1400_ai_ci",
  "utf8mb4_uca1400_turkish_ai_ci",
  ...COLLATION_ALIASES.map(([, name]) => name),
].flatMap((name) => (name.includes("uca1400") ? [`${name.replace("utf8mb4_", "")} utf8mb4 ${name}`] : []));
const MYSQL_0900 = [
  ...COLLATION_ALIASES.map(([name]) => `${name} utf8mb4`),
  "utf8mb4_ja_0900_as_cs utf8mb4",
  "utf8mb4_zh_0900_as_cs utf8mb4",
];

export const MYSQL_8_4 = answer(
  [
    "8.4.13",
    "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION",
    "latin1",
  ],
  [
    ...COMMON,
    "utf8mb3_general_ci utf8mb3",
    "utf8mb4_general_ci utf8mb4",
    "utf8mb4_bin utf8mb4",
    "utf8mb4_unicode_ci utf8mb4",
    "utf8mb4_unicode_520_ci utf8mb4",
    ...MYSQL_0900,
  ],
);
export const MARIADB_10_3 = answer(
  ["10.3.39-MariaDB-1:10.3.39+maria~ubu2004", MARIADB_MODE, "utf8"],
  [...COMMON, "utf8_general_ci utf8", ...MARIADB_UTF8MB4],
);
export const MARIADB_10_11 = answer(
  ["10.11.20-MariaDB-ubu2204", MARIADB_MODE, "utf8mb3"],
  [...withFullName([...COMMON, "utf8mb3_general_ci utf8mb3", ...MARIADB_UTF8MB4]), ...MARIADB_UCA1400],
);
export const MARIADB_11_4 = answer(
  ["11.4.14-MariaDB-ubu2404", MARIADB_MODE, "utf8mb3"],
  [
    ...withFullName([
      ...COMMON,
      "utf8mb3_general_ci utf8mb3",
      ...MARIADB_UTF8MB4,
      ...COLLATION_ALIASES.map(([name]) => `${name} utf8mb4`),
    ]),
    ...MARIADB_UCA1400,
  ],
);
