/**
 * Seeded generator of text with one planted secret.
 *
 * A secret is written in one accepted spelling, wrapped in zero to three JSON
 * encodings, and optionally surrounded by noise that mis-pairs quotes. Secret
 * letters come from an alphabet no name, wrapper, or noise word uses, so
 * {@link visibleSecretLetters} counts exactly the secret characters an output
 * still shows.
 */
import { makeRandom } from "./redaction-documents.ts";

const SECRET_LETTERS = "QZXJV";

export interface Rng {
  readonly int: (bound: number) => number;
  readonly pick: <T>(items: readonly T[]) => T;
  readonly chance: (probability: number) => boolean;
}

export const makeRng = (seed: number): Rng => {
  const next = makeRandom(seed);
  const int = (bound: number): number => Math.floor(next() * bound);
  return {
    int,
    pick: <T>(items: readonly T[]): T => {
      const item = items[int(items.length)];
      if (item === undefined) throw new RangeError("empty choice");
      return item;
    },
    chance: (probability) => next() < probability,
  };
};

export interface PlantedSecret {
  readonly text: string;
  readonly secret: string;
  readonly form: string;
  /** JSON encodings around the secret's own spelling. */
  readonly depth: number;
  /** The whole text is one JSON document. */
  readonly document: boolean;
  /** No noise was added, so the spelling is one the grammar accepts. */
  readonly clean: boolean;
}

const ASSIGNMENT_NAMES = ["password", "DB_PASSWORD", "API_TOKEN", "secret", "auth", "api_key"] as const;
const COLON_NAMES = ["password", "db_password", "api_key", "token", "client_secret"] as const;
const QUERY_NAMES = ["sig", "signature", "token", "access_token", "api_key"] as const;
const FLAG_NAMES = ["--password", "--db-password", "--api-key", "--auth-token"] as const;
const NOISE_LINES = ["x: 1", "service: web", "host: db", "done in 3s", "step 2 of 5"] as const;
const NOISE_PARTS = [
  "it's ",
  '"',
  "'",
  ' "x',
  'say "x": ',
  "\\",
  "\\n",
  '{"a": "',
  "'}",
  '")',
  " b'",
  '\\"',
  " ok ",
  "''",
  '""',
  ": ",
  "=",
] as const;

/** A vendor token whose body repeats the secret, so its letters are the secret's own. */
const vendorToken = (secret: string, rng: Rng): string => {
  const [prefix, length] = rng.pick([
    ["ghp_", 36],
    ["ghs_1234_", 60],
    ["glpat-", 20],
    ["xoxb-1234567890-", 24],
    ["sk_live_", 24],
    ["npm_", 36],
    ["sk-ant-api03-", 95],
    ["AIza", 35],
  ] as const);
  return `${prefix}${secret.repeat(16).slice(0, length)}`;
};

interface Spelling {
  readonly name: string;
  /** The spelling must begin a line: the block-mapping key forms. */
  readonly lineStart: boolean;
  readonly write: (secret: string, rng: Rng) => string;
}

const SPELLINGS: readonly Spelling[] = [
  { name: "assign-bare", lineStart: false, write: (s, r) => `${r.pick(ASSIGNMENT_NAMES)}=${s}` },
  {
    name: "assign-double",
    lineStart: false,
    write: (s, r) => `${r.pick(ASSIGNMENT_NAMES)}="${r.pick(["", "two words ", 'a\\"'])}${s}"`,
  },
  {
    name: "assign-single",
    lineStart: false,
    write: (s, r) => `${r.pick(ASSIGNMENT_NAMES)}='${r.pick(["", "two words ", "it''s "])}${s}'`,
  },
  { name: "assign-spaced", lineStart: false, write: (s, r) => `${r.pick(ASSIGNMENT_NAMES)} = "${s}"` },
  {
    name: "assign-lines",
    lineStart: false,
    write: (s, r) => `${r.pick(ASSIGNMENT_NAMES)}="first\n${s}"`,
  },
  {
    name: "colon-quoted",
    lineStart: false,
    write: (s, r) => {
      const quote = r.pick(['"', "'"]);
      return `set ${r.pick(COLON_NAMES)}: ${quote}${s}${quote}`;
    },
  },
  { name: "yaml-plain", lineStart: true, write: (s, r) => `${r.pick(COLON_NAMES)}: ${s} more` },
  { name: "yaml-list", lineStart: true, write: (s, r) => `  - ${r.pick(COLON_NAMES)}: "${s}"` },
  {
    name: "yaml-block",
    lineStart: true,
    write: (s, r) => `${r.pick(COLON_NAMES)}: |\n  ${s}\n  tail\nnext: ok`,
  },
  {
    name: "member-double",
    lineStart: false,
    write: (s, r) => `{"${r.pick(COLON_NAMES)}":"${s}","user":"bob"}`,
  },
  { name: "member-single", lineStart: false, write: (s, r) => `{'${r.pick(COLON_NAMES)}': '${s}'}` },
  { name: "bearer", lineStart: false, write: (s) => `Authorization: Bearer ${s}` },
  {
    name: "query",
    lineStart: false,
    write: (s, r) => `https://h.test/p?a=1&${r.pick(QUERY_NAMES)}=${s}&page=2`,
  },
  { name: "userinfo", lineStart: false, write: (s) => `mysql://drupal:${s}@database/db` },
  {
    name: "word-parts",
    lineStart: false,
    write: (s, r) =>
      `${r.pick(ASSIGNMENT_NAMES)}=${r.pick([`'abc'"${s}"`, `"abc""${s}"`, `'it'\\''${s}'`, `'abc'def"${s}"`, `"abc"'${s}'`])}`,
  },
  {
    name: "apostrophe-lines",
    lineStart: false,
    write: (s, r) => `${r.pick(COLON_NAMES)}: 'abc\nit''s ${s}\nend'`,
  },
  {
    name: "after-lines",
    lineStart: false,
    write: (s, r) => {
      const first = r.pick(['"a\nb"', "'it''s\nb'", "'a\nb'"]);
      const name = r.pick(ASSIGNMENT_NAMES);
      const second = r.pick([`${name}="${s}"`, `${name}="${s}`, `"${name}="${s}"`, `"; ${name}="${s}"`]);
      return `${r.pick([`${r.pick(COLON_NAMES)}: `, `${name}=`])}${first} ${second}`;
    },
  },
  {
    name: "quoted-message",
    lineStart: false,
    write: (s, r) => {
      const [outer, inner] = r.pick([
        ['"', "'"],
        ["'", '"'],
      ] as const);
      return `Invalid ${outer}${r.pick(COLON_NAMES)}: ${inner}${s}${inner}${outer}`;
    },
  },
  {
    name: "vendor-token",
    lineStart: false,
    write: (s, r) => {
      const token = vendorToken(s, r);
      return r.pick([
        `pushed with ${token} ok`,
        `https://${token}@h.test/r`,
        `NOTIFY=${token}`,
        `(${token})`,
      ]);
    },
  },
  { name: "flag-bare", lineStart: false, write: (s, r) => `tool ${r.pick(FLAG_NAMES)} ${s} db` },
  {
    name: "flag-quoted",
    lineStart: false,
    write: (s, r) =>
      `tool ${r.pick(FLAG_NAMES)}  ${r.pick([`"two words ${s}"`, `'${s}'`, `'it'\\''s ${s}'`, `"abc"'${s}'`])} db`,
  },
  {
    name: "colored",
    lineStart: true,
    write: (s, r) =>
      r.pick([
        `\u001b[34m"password"\u001b[0m: \u001b[32m"${s}"\u001b[0m`,
        `\u001b[34m"password"\u001b[0m: \u001b[32m"first\n${s}"\u001b[0m`,
        `\u001b[32mtoken: ${s} more`,
        `\u001b[1mauth\u001b[0m=\u001b[32m${s}\u001b[0m`,
        `Bearer \u001b[32m${s}\u001b[0m`,
        `\u001b[32mhttps://u:${s}@h.test`,
        `\u001b[2K\u001b[1G${vendorToken(s, r)}`,
        `tool --password\u001b[0m ${s} db`,
      ]),
  },
  // Each value is one edit away from the program text, counts, and literals that stay readable.
  {
    name: "code-lookalike",
    lineStart: false,
    write: (s, r) =>
      r.pick([
        `DB_PASSWORD==${s}`,
        `password = [${s}, 1]`,
        `password = aB3(${s}!k`,
        `password = aB3(${s}#1)`,
        `password = read(${s}).9`,
        `password=read(${s})`,
        `token = new${s}`,
        `token = null${s}`,
        `tokens=12${s}`,
        `password="!${s}"`,
        `password="!"'${s}'`,
      ]),
  },
  {
    name: "yaml-lookalike",
    lineStart: true,
    write: (s, r) =>
      `${r.pick(COLON_NAMES)}: ${r.pick([`string${s}`, `string ${s}`, `[${s}]`, `!reset ${s}`, `12${s}`, `{ ${s}`])}`,
  },
];

export const PLANTED_FORMS: readonly string[] = SPELLINGS.map((spelling) => spelling.name);

const makeSecret = (rng: Rng): string => {
  const length = 6 + rng.int(7);
  const digitAt = 1 + rng.int(length - 2);
  let secret = "";
  for (let index = 0; index < length; index += 1)
    secret += index === digitAt ? String(2 + rng.int(8)) : rng.pick([...SECRET_LETTERS]);
  return secret;
};

/** How serializers spell a string: plain, with escaped slashes, or with `&` as `\u0026`. */
const encodeString = (text: string, rng: Rng): string => {
  const encoded = JSON.stringify(text);
  const style = rng.int(4);
  if (style === 0) return encoded.replaceAll("/", "\\/");
  if (style === 1) return encoded.replaceAll("&", "\\u0026");
  return encoded;
};

const wrap = (text: string, rng: Rng): { readonly text: string; readonly document: boolean } => {
  const encoded = encodeString(text, rng);
  const style = rng.int(4);
  if (style === 0) return { text: `{"c":${encoded}}`, document: true };
  if (style === 1) return { text: `{"c":${encoded},"user":"bob"}`, document: true };
  if (style === 2) return { text: `log msg=${encoded} done`, document: false };
  return { text: encoded, document: true };
};

const noisy = (line: string, rng: Rng): string => {
  let left = "";
  let right = "";
  for (let count = rng.int(3); count > 0; count -= 1) left += rng.pick(NOISE_PARTS);
  for (let count = rng.int(3); count > 0; count -= 1) right += rng.pick(NOISE_PARTS);
  return `${left}${line}${right}`;
};

/** One planted secret. `noise` is the probability that quotes around it are mis-paired. */
export const plantSecret = (rng: Rng, noise: number): PlantedSecret => {
  const spelling = rng.pick(SPELLINGS);
  const secret = makeSecret(rng);
  const depth = rng.int(4);
  const dirty = rng.chance(noise);
  let text = spelling.write(secret, rng);
  if (dirty && !spelling.lineStart && rng.chance(0.5)) text = noisy(text, rng);
  // A block-mapping key is one only at a line start, which an encoded string's first character is not.
  if (depth > 0 && (spelling.lineStart || rng.chance(0.5))) text = `${rng.pick(NOISE_LINES)}\n${text}`;
  if (rng.chance(0.5)) text = `${text}\n${rng.pick(NOISE_LINES)}`;
  let document = false;
  for (let level = 0; level < depth; level += 1) {
    const wrapped = wrap(text, rng);
    text = dirty && rng.chance(0.3) ? noisy(wrapped.text, rng) : wrapped.text;
    document = wrapped.document && text === wrapped.text;
  }
  if (dirty && depth === 0 && spelling.lineStart) text = `${text}${rng.pick(NOISE_PARTS)}`;
  return { text, secret, form: spelling.name, depth, document, clean: !dirty };
};

/** How many secret letters `output` still shows. */
export const visibleSecretLetters = (output: string): number => {
  let count = 0;
  for (let index = 0; index < output.length; index += 1)
    if (SECRET_LETTERS.includes(output.charAt(index))) count += 1;
  return count;
};
