import type { MysqlFamily } from "@lando/sdk/database-creds";
import { unsupportedDumpError } from "./dump-incompatible.ts";
import { type MysqlServer, judgeCollation } from "./mysql-collations.ts";
import { judgeSqlModes } from "./mysql-sql-modes.ts";
import {
  type QuoteRules,
  type Settled,
  type StopReason,
  type Stopped,
  byteText,
  makeStatementScanner,
} from "./mysql-statement-scanner.ts";
import {
  type SqlToken,
  type StatementSlot,
  afterSemicolon,
  databaseNameSlots,
  ddlCollationSlots,
  definerSlots,
  isReplicationSetting,
  isSymbol,
  isWord,
  mayChangeSession,
  quotedSql,
  sessionSetting,
  sessionSlots,
  setAssignments,
  tokenizeStatement,
  userVariable,
  userVariables,
  variableName,
} from "./mysql-statement-tokens.ts";
import type { DumpAdjustment } from "./schemas.ts";

type CollationAdjustment = Extract<DumpAdjustment, { readonly kind: "collation" }>;
type RemovalKind = Exclude<DumpAdjustment["kind"], "collation" | "sql-mode">;
const removalKinds = [
  "sandbox-line",
  "definer",
  "replication",
  "database-name",
] as const satisfies ReadonlyArray<RemovalKind>;

export interface DumpAdjuster {
  /** Feeds the next chunk; returns adjusted bytes ready to emit, possibly none. */
  readonly push: (chunk: Uint8Array) => ReadonlyArray<Uint8Array>;
  /** Ends the input; returns any bytes still held. */
  readonly end: () => ReadonlyArray<Uint8Array>;
  /** Fired rules with nonzero counts: the removals, then collations and SQL modes, each by name. */
  readonly adjustments: () => ReadonlyArray<DumpAdjustment>;
  /** Where and why the rest of the dump went through unread, if it did. */
  readonly stopped: () => Stopped | undefined;
}

/** The server a dump is going to, when it described itself; see `parseMysqlServer`. */
export type MysqlDumpTarget = {
  readonly service: string;
  /** The database the dump loads into. */
  readonly database: string;
  readonly server: MysqlServer;
};

const sandbox = /^\/\*M?!999999\\- enable the sandbox mode \*\/ ?\r?\n$/;

/**
 * Client character sets in which a byte below 0x80 always means its ASCII character. In the others a
 * client can use, it can be the second half of a character, as in `gbk`, or a letter, as in `swe7`.
 */
const QUOTE_SAFE_CHARSETS = new Set(
  (
    "utf8 utf8mb3 utf8mb4 ascii binary armscii8 cp1250 cp1251 cp1256 cp1257 cp850 cp852 cp866 dec8 " +
    "eucjpms euckr gb2312 geostd8 greek hebrew hp8 keybcs2 koi8r koi8u latin1 latin2 latin5 latin7 " +
    "macce macroman tis620 ujis"
  ).split(" "),
);

/** The SQL modes that turn on ANSI_QUOTES, alone or as part of a combination, except MSSQL. */
const ANSI_QUOTE_MODES = ["ANSI_QUOTES", "ANSI", "DB2", "MAXDB", "ORACLE", "POSTGRESQL"];

/** First words of statements that leave `sql_mode` and the client character set as they are. */
const NEUTRAL_WORDS = new Set(
  (
    "alter analyze change check checksum commit create deallocate delete desc describe do drop explain " +
    "flush grant insert install kill load lock optimize purge release rename repair replace reset " +
    "revoke rollback savepoint select show start stop table truncate uninstall unlock update use " +
    "values with xa"
  ).split(" "),
);
const HELD_WORDS = new Set(["alter", "begin", "create", "execute", "prepare", "set"]);

/** What the dump shows about a value: its text, and every statement it can hold if it is one. */
type KnownValue = {
  readonly text: string | undefined;
  readonly statements: ReadonlyArray<string | undefined>;
};
const UNKNOWN: KnownValue = { text: undefined, statements: [] };

/**
 * Follows the session settings that decide how quotes read: `sql_mode` and `character_set_client`,
 * and the user variables dumps save them in. Anything the dump does not show is unknown.
 */
const makeSession = (server: MysqlServer | undefined) => {
  // Without a server to ask, assume the settings every supported release starts with.
  let sqlMode: string | undefined = server?.sqlMode ?? "";
  let charset: string | undefined = server?.clientCharset ?? "utf8mb4";
  const variables = new Map<string, KnownValue>();
  /** Variables that something other than a plain `SET` names, which may set them now or later. */
  const distrusted = new Set<string>();
  let distrustAll = false;

  /**
   * The SQL mode as the server gets it: without the names Lando takes out of the statement. A list
   * the server lacks a mode of ends the import, so nothing after it matters.
   */
  const receivedMode = (value: string): string => {
    const verdict = server === undefined ? undefined : judgeSqlModes(server, value);
    if (verdict?._tag === "missing") return "";
    return verdict?._tag === "drop" ? verdict.value : value;
  };

  /** Stops trusting a user variable for good, or all of them when its name cannot be read. */
  const distrustVariable = (name: string | undefined): void => {
    if (name === undefined) distrustAll = true;
    else distrusted.add(name);
  };

  const variable = (name: string): KnownValue =>
    distrustAll || distrusted.has(name) ? UNKNOWN : (variables.get(name) ?? UNKNOWN);

  /** Stops trusting every user variable these tokens name, for good. */
  const distrust = (tokens: ReadonlyArray<SqlToken>): void => userVariables(tokens).forEach(distrustVariable);

  /**
   * Reads a value written in one of the ways dumps write them, and nothing else; `written` has the
   * settings the same statement already assigned.
   */
  const resolve = (value: ReadonlyArray<SqlToken>, written: ReadonlySet<string>): KnownValue => {
    const [first] = value;
    if (value.length === 1 && first !== undefined) {
      if (first.kind === "symbol" || isWord(first, "default", "null")) return UNKNOWN;
      return { text: first.text, statements: first.kind === "quoted" ? [quotedSql(first)] : [] };
    }
    const shape = value.map(({ kind, text }) => ({ word: "w", quoted: "q", symbol: text })[kind]).join("");
    // `IF(@supported, 'SET ...', 'SELECT 0')`, which Percona Server's mysqldump prepares.
    if (isWord(first, "if") && /^w\(@[wq],q,q\)$/u.test(shape))
      return { text: undefined, statements: [value[5], value[7]].map((token) => token && quotedSql(token)) };
    // `IFNULL(@OLD_SQL_MODE, '')`, which HeidiSQL restores settings with: a known value is not NULL.
    const name = userVariable(
      isWord(first, "ifnull") && /^w\(@[wq],q\)$/u.test(shape) ? value.slice(2, 4) : value,
    );
    if (name !== undefined) return written.has(`@${name}`) ? UNKNOWN : variable(name);
    const setting = sessionSetting(value);
    if (setting === undefined) distrust(value);
    if (setting === undefined || written.has(setting)) return UNKNOWN;
    if (setting === "sql_mode") return { text: sqlMode, statements: [] };
    return setting === "character_set_client" ? { text: charset, statements: [] } : UNKNOWN;
  };

  /**
   * Whether every statement that `PREPARE name FROM value` can stand for is known to change nothing here.
   * Reading stops at any other, so that whatever a dump executes by name later is harmless.
   */
  const preparesHarmless = (
    tokens: ReadonlyArray<SqlToken>,
    read: (sql: string) => ReadonlyArray<SqlToken> | undefined,
    ansiQuotes: boolean,
  ): boolean => {
    const { statements } = resolve(tokens.slice(3), new Set());
    const harmless = statements.flatMap((sql) => {
      const inner = sql === undefined ? undefined : read(sql);
      return inner === undefined || mayChangeSession(inner, ansiQuotes) ? [] : [inner];
    });
    for (const inner of harmless) distrust(inner);
    return statements.length > 0 && harmless.length === statements.length;
  };

  const assign = (tokens: ReadonlyArray<SqlToken>) => {
    const assignments = setAssignments(tokens);
    if (assignments === undefined) return undefined;
    const written = new Set<string>();
    // The server reads every value before it changes any setting.
    const changes = assignments.map((assignment): (() => void) => {
      switch (assignment._tag) {
        case "names": {
          const { text } = resolve([assignment.charset], written);
          written.add("character_set_client");
          return () => {
            charset = text;
          };
        }
        case "variable": {
          const { name } = assignment;
          const value = resolve(assignment.value, written);
          written.add(`@${name}`);
          return () => variables.set(name, value);
        }
        case "session": {
          const { name } = assignment;
          const { text } = resolve(assignment.value, written);
          written.add(name);
          return () => {
            if (name === "sql_mode") sqlMode = text === undefined ? undefined : receivedMode(text);
            if (name === "character_set_client") charset = text;
          };
        }
        default:
          return assignment satisfies never;
      }
    });
    for (const change of changes) change();
    return assignments;
  };

  return {
    assign,
    preparesHarmless,
    distrust,
    distrustVariable,
    /** How quotes read now, or why that is not known. */
    rules: (): QuoteRules | StopReason => {
      const name = charset?.toLowerCase();
      if (name === undefined || sqlMode === undefined) return "session-change";
      if (!QUOTE_SAFE_CHARSETS.has(name)) return "unknown-charset";
      const modes = sqlMode.toUpperCase().split(",");
      // A number other than 0 is a bit mask whose meaning differs between servers; names such as DB2 and
      // MYSQL40 are not. MSSQL makes `[name]` a quoted name, on MariaDB.
      if (!modes.every((mode) => /^(?:0|[A-Z_][A-Z0-9_]*)?$/u.test(mode) && mode !== "MSSQL"))
        return "session-change";
      return {
        backslashEscapes: !modes.includes("NO_BACKSLASH_ESCAPES"),
        ansiQuotes: modes.some((mode) => ANSI_QUOTE_MODES.includes(mode)),
      };
    },
  };
};

/**
 * Edits a MySQL or MariaDB dump on its way to a client that runs as the app user. The scanner's
 * invariants say what may change (see `mysql-statement-scanner.ts`); every edit here reads the same
 * tokens as the session does, and a statement after which the session is unknown is not edited:
 * - `sandbox-line`: the line `mariadb-dump` writes first since MariaDB 10.5.25, 10.6.18, 10.11.8,
 *   11.0.6, 11.1.5, 11.2.4, and 11.4.2 (`/*!` form, later releases `/*M!`). Only MariaDB clients from
 *   those releases on read its `\-` command; the import client restricts itself with an option instead.
 * - `replication`: `SET @@SESSION.SQL_LOG_BIN` and `SET @@GLOBAL.GTID_PURGED` statements, which need
 *   administrator privileges and mean nothing to a database that never replicates.
 * - `definer`: `DEFINER=` clauses at the head of view, trigger, routine, and event definitions, so the
 *   importing user owns those objects instead of an account that needs SUPER to name and may not exist.
 * - `collation`: collations `target` lacks, in database, table, and column options and in the
 *   connection's own setting, replaced by the closest one Lando knows there. Without one, `push` and
 *   `end` throw `SqlDumpIncompatibleError`. Without a `target`, collations stay as they are.
 * - `sql-mode`: names in a session `sql_mode` list that `target` lacks and nothing in the dump depends
 *   on. A name whose loss could change what the SQL does throws the same error.
 * - `database-name`: the source database's name in the `ALTER DATABASE` that dumps write around triggers
 *   and routines. The app user may not alter that database, and without a name both servers alter the
 *   current one, which is the one the dump means.
 */
export const makeMysqlDumpAdjuster = (
  client: MysqlFamily,
  target?: MysqlDumpTarget | undefined,
): DumpAdjuster => {
  const removals: Record<RemovalKind, number> = {
    "sandbox-line": 0,
    definer: 0,
    replication: 0,
    "database-name": 0,
  };
  const collations = new Map<string, CollationAdjustment>();
  const sqlModes = new Map<string, number>();
  const session = makeSession(target?.server);
  /** Whether the dump has picked a database itself, so that the current one may not be the target. */
  let picksDatabase = false;

  /** What to write in a slot, or `undefined` to leave it as it is. */
  const replacementFor = (slot: StatementSlot): string | undefined => {
    if (slot.kind === "definer") {
      removals.definer += 1;
      return slot.filler;
    }
    if (target === undefined) return undefined;
    const { service, database, server } = target;
    switch (slot.kind) {
      case "collation": {
        const from = slot.name;
        const verdict = judgeCollation(server, from, slot.charset);
        if (verdict._tag === "keep") return undefined;
        if (verdict._tag === "missing")
          throw unsupportedDumpError(service, server.dialect, "collation", from);
        const { name: to, basis } = verdict;
        const count = (collations.get(from)?.count ?? 0) + 1;
        collations.set(from, { kind: "collation", from, to, basis, count });
        return to;
      }
      case "sql-mode": {
        const verdict = judgeSqlModes(server, slot.value);
        if (verdict._tag === "keep") return undefined;
        if (verdict._tag === "missing")
          throw unsupportedDumpError(service, server.dialect, "sql-mode", verdict.name);
        for (const mode of verdict.names) sqlModes.set(mode, (sqlModes.get(mode) ?? 0) + 1);
        return `${slot.quote}${verdict.value}${slot.quote}`;
      }
      case "database-name":
        if (picksDatabase || slot.name === byteText(Buffer.from(database))) return undefined;
        removals["database-name"] += 1;
        return "";
      default:
        return slot satisfies never;
    }
  };

  const fill = (statement: Uint8Array, slots: ReadonlyArray<StatementSlot>): ReadonlyArray<Uint8Array> => {
    const output: Uint8Array[] = [];
    let from = 0;
    for (const slot of slots) {
      const replacement = replacementFor(slot);
      if (replacement === undefined) continue;
      output.push(statement.subarray(from, slot.start), Buffer.from(replacement, "latin1"));
      from = slot.end;
    }
    output.push(statement.subarray(from));
    return output;
  };

  const server = target?.server;
  const reader = { client, server };
  const dollarQuotes =
    server === undefined ? client === "mysql" : server.dialect === "mysql" && server.version >= 80_100;
  const initial = session.rules();
  let quotes = typeof initial === "string" ? { backslashEscapes: true, ansiQuotes: false } : initial;
  const tokenize = (text: string, head: boolean) =>
    tokenizeStatement(text, {
      reader,
      backslashEscapes: quotes.backslashEscapes,
      dollarQuotes,
      head,
    });

  /** What a statement needs done to it: something in its place, or some of its text replaced. */
  type Edit = "drop" | ReadonlyArray<StatementSlot>;
  const NOTHING: Edit = [];

  /** Follows what a complete statement does to the session, and says what to change in it. */
  const follow = (text: string): Edit | { readonly stop: StopReason } => {
    const statement = tokenize(text, false);
    if (statement === undefined) return { stop: "ambiguous-quote" };
    const stop = afterSemicolon(statement.tokens);
    if (stop !== undefined) return { stop };
    // People write `;` before a delimiter of their own, too.
    const last = statement.tokens.findLastIndex((token) => !isSymbol(token, ";"));
    const tokens = statement.tokens.slice(0, last + 1);
    const certain = Math.min(statement.certain, tokens.length);
    const allCertain = statement.certain === statement.tokens.length;
    // Its head is certain, and nothing but a plain value follows even where another server may skip.
    if (certain > 6 && tokens[0]?.start === 0 && isReplicationSetting(tokens)) return "drop";
    const word = certain > 0 && tokens[0]?.kind === "word" ? tokens[0].text : undefined;
    if (word !== undefined && NEUTRAL_WORDS.has(word)) {
      if (word === "use") picksDatabase = true;
      const [definer] = definerSlots(text, tokens.slice(0, certain));
      // An account such as `app@10.0.%` reads like a variable.
      session.distrust(
        tokens.filter(({ start }) => definer === undefined || start < definer.start || start >= definer.end),
      );
      return [
        ...(definer === undefined ? [] : [definer]),
        ...(allCertain
          ? [...databaseNameSlots(tokens, quotes.ansiQuotes), ...ddlCollationSlots(tokens)]
          : []),
      ];
    }
    if (!allCertain) {
      session.distrust(tokens);
      return mayChangeSession(tokens, quotes.ansiQuotes) ? { stop: "session-change" } : NOTHING;
    }
    const isKnown = (known: boolean): typeof NOTHING | { readonly stop: StopReason } =>
      known ? NOTHING : { stop: "unknown-statement" };
    switch (word) {
      case undefined:
        // The server runs nothing of a statement made of comments.
        return isKnown(tokens.length === 0);
      case "set":
        // The clients drop the line break after such a line, which can turn what follows into a comment.
        if (
          tokens.some(
            ({ kind, text: name, start }) =>
              kind === "word" && name.startsWith("delimiter") && text[start - 1] === "\n",
          )
        )
          return { stop: "session-change" };
        return (
          session.assign(tokens)?.flatMap((assignment) => sessionSlots(assignment, quotes.ansiQuotes)) ?? {
            stop: "session-change",
          }
        );
      case "prepare":
        return isKnown(
          session.preparesHarmless(tokens, (sql) => tokenize(sql, false)?.tokens, quotes.ansiQuotes),
        );
      case "execute":
        // `EXECUTE name`, and not `EXECUTE IMMEDIATE`, which prepares a statement of its own.
        session.distrust(tokens);
        return isKnown(
          !isWord(tokens[1], "immediate") && (tokens.length === 2 || isWord(tokens[2], "using")),
        );
      case "begin":
        // MariaDB's `BEGIN NOT ATOMIC` runs a whole program.
        return isKnown(tokens.length === 1 || (tokens.length === 2 && isWord(tokens[1], "work")));
      default:
        return isKnown(false);
    }
  };

  const settle = (statement: Uint8Array): Settled => {
    const edit = follow(byteText(statement));
    if (typeof edit === "object" && "stop" in edit) return edit.stop;
    const rules = session.rules();
    if (typeof rules === "string") return rules;
    quotes = rules;
    if (edit !== "drop") return { output: fill(statement, edit), rules };
    removals.replication += 1;
    return { output: [], rules };
  };

  /** A statement too long to hold may define or load anything, as long as it changes no setting. */
  const passOversized = (head: Uint8Array): StopReason | undefined => {
    session.distrustVariable(undefined);
    const statement = tokenize(byteText(head), true);
    const first = statement !== undefined && statement.certain > 0 ? statement.tokens[0] : undefined;
    return first?.kind === "word" && NEUTRAL_WORDS.has(first.text) ? undefined : "statement-too-large";
  };

  const scanner = makeStatementScanner(client, initial, dollarQuotes, {
    classify: (word) => {
      if (HELD_WORDS.has(word)) return "hold";
      return word === "" || NEUTRAL_WORDS.has(word) ? "skip" : "stop";
    },
    settle,
    passOversized,
    namesVariable: (text) => session.distrustVariable(variableName(text)),
    picksDatabase: () => {
      picksDatabase = true;
    },
    dropFirstLine: (line) => {
      if (!sandbox.test(byteText(line))) return false;
      removals["sandbox-line"] += 1;
      return true;
    },
    isClientLine: (line) => sandbox.test(byteText(line)),
  });

  return {
    push: scanner.push,
    end: scanner.end,
    stopped: scanner.stopped,
    adjustments: () => [
      ...removalKinds.flatMap((kind) => (removals[kind] > 0 ? [{ kind, count: removals[kind] }] : [])),
      ...[...collations.values()].toSorted((left, right) => (left.from < right.from ? -1 : 1)),
      ...[...sqlModes]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([mode, count]) => ({ kind: "sql-mode" as const, mode, count })),
    ],
  };
};

export const adjustDumpStream = (adjuster: DumpAdjuster): TransformStream<Uint8Array, Uint8Array> =>
  new TransformStream({
    transform: (chunk, controller) => {
      for (const bytes of adjuster.push(chunk)) controller.enqueue(bytes);
    },
    flush: (controller) => {
      for (const bytes of adjuster.end()) controller.enqueue(bytes);
    },
  });
