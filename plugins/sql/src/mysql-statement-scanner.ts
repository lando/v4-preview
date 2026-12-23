/**
 * Splits a MySQL or MariaDB dump into statements the way the command-line client does, in one pass
 * over the bytes, and lets a handler edit the ones it can prove.
 *
 * A dump holds other people's data, so a wrong edit is worse than a missing one. These hold for what dump
 * tools and people write, and `test/dump-invariants.test.ts` checks them against generated dumps. The
 * limit is SQL built to get around them: a stored program's body is not parsed, so statements hidden
 * after one under a custom delimiter can change the session unseen.
 *
 * 1. Chunks do not matter. The output, the counts, and the place where reading stops depend only on
 *    the bytes, never on how they were split. Every limit is therefore a fixed distance from the
 *    start of a statement or line, and every decision waits until the bytes it needs have arrived.
 * 2. Only statements are edited. String literals, quoted names, comments, dollar-quoted text, routine
 *    bodies, and rows go through byte for byte, whatever they contain. What they contain never stops
 *    the reading either, unless the client and the server disagree about where they end.
 * 3. Stopping is verbatim. From the first byte of the statement at which reading stops, the output is
 *    the input. Nothing of that statement is removed, changed, or repeated.
 * 4. An edit is a whole, proven construct. The handler sees a statement only once its end is certain,
 *    under the delimiter and quote rules in force, and either all of an edit happens or none of it.
 *    What the server runs is decided in one place, `tokenizeStatement`, for edits and for following
 *    the session alike.
 *
 * Reading stops as soon as one of these cannot be kept, and `stopped` says where and why.
 */
import type { MysqlFamily } from "@lando/sdk/database-creds";

const LF = 0x0a;
const CR = 0x0d;
const STAR = 0x2a;
const DASH = 0x2d;
const SLASH = 0x2f;
const HASH = 0x23;
const BANG = 0x21;
const BACKSLASH = 0x5c;
const SINGLE_QUOTE = 0x27;
const DOUBLE_QUOTE = 0x22;
const BACKTICK = 0x60;
const DOLLAR = 0x24;
const SEMICOLON = 0x3b;
const AT = 0x40;

/** Longest stretch before a statement's first word, client command, or dollar tag worth reading. */
const HEAD_LIMIT = 1024;
/** The clients cut a longer delimiter short. */
const DELIMITER_LIMIT = 15;
/** Longer than the sandbox line. */
const LINE_LIMIT = 64;
/** Longer than every first word that means something here. */
const WORD_LIMIT = 16;
/** Longer than a user variable's name with its quotes, and the start of a delimiter after it. */
const VARIABLE_LIMIT = 96;
/** How far to look for a closing quote byte by byte before searching natively. */
const NEAR = 64;
/**
 * A version comment that reads the same whether or not the server runs it, as in the rows of MySQL's
 * Sakila sample: `/*!50705 0x0000,*\/`.
 */
const INERT_COMMENT = /^\/\*M?![A-Za-z0-9 \t-\r,.()+]*\*\//u;
/** Statements longer than this pass through unchanged after a look at their head. */
const HELD_LIMIT = 4 * 1024 * 1024;

/** One character per byte, so offsets in the text also index the bytes. */
export const byteText = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");

const isBlank = (byte: number | undefined): boolean =>
  byte === 0x20 || (byte !== undefined && byte >= 9 && byte <= 13);

const isLetter = (byte: number): boolean => (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a;
/** A letter, digit, `_`, `$`, or a byte outside ASCII: what an unquoted name can contain. */
const isNameByte = (byte: number): boolean =>
  isLetter(byte) || (byte >= 0x30 && byte <= 0x39) || byte === 0x5f || byte === DOLLAR || byte >= 0x80;

/** How the session reads quotes. */
export type QuoteRules = {
  readonly backslashEscapes: boolean;
  readonly ansiQuotes: boolean;
};

/** Why the rest of a dump goes through unread. */
export type StopReason =
  /** A statement Lando does not know, which could change how the rest reads. */
  | "unknown-statement"
  /** The SQL mode or client character set was set from a value the dump does not show. */
  | "session-change"
  /** A client character set whose quotes Lando cannot follow. */
  | "unknown-charset"
  /** Quotes or comments that the client and the server can read differently. */
  | "ambiguous-quote"
  | "dollar-quote"
  /** A command for the client itself, such as `source`. */
  | "client-command"
  /** A statement too long to hold that could change how the rest reads. */
  | "statement-too-large";

/** Where reading stopped: the 1-based position of the statement's first byte. */
export type Stopped = { readonly reason: StopReason; readonly byte: number };

/** What to do with a statement handed to `settle`. */
export type Settled =
  | {
      /** Bytes to send in its place, before its delimiter. */
      readonly output: ReadonlyArray<Uint8Array>;
      /** The rules that apply after it. */
      readonly rules: QuoteRules;
    }
  | StopReason;

export type StatementHandler = {
  /**
   * Says what to do with a statement by its first word, in lower case: hold and settle it, let it
   * through unread, or stop. A statement that starts with a version comment is always held, because
   * which word comes first depends on the server.
   */
  readonly classify: (word: string) => "hold" | "skip" | "stop";
  /** Judges a complete statement, without its delimiter. */
  readonly settle: (statement: Uint8Array) => Settled;
  /** Judges a statement too long to hold by its start. It goes through unchanged either way. */
  readonly passOversized: (head: Uint8Array) => StopReason | undefined;
  /** Tells that a statement let through unread names a user variable, given what follows its `@`. */
  readonly namesVariable: (text: string) => void;
  /** Tells that the dump picks a database with `USE`. */
  readonly picksDatabase: () => void;
  /** Judges the dump's first line, given when it starts with a comment; true drops it. */
  readonly dropFirstLine: (line: Uint8Array) => boolean;
  /** Whether a line is a client command that only a leading comment hides; such a line passes. */
  readonly isClientLine: (line: Uint8Array) => boolean;
};

type Phase =
  /** Between statements. */
  | "between"
  /** Inside a statement that goes through unread. */
  | "skip"
  /** Inside a statement held for `settle`. */
  | "hold"
  /** The dump can no longer be read safely; everything passes. */
  | "stopped";

/** Where the reader stands inside a statement. */
type Quote = typeof SINGLE_QUOTE | typeof DOUBLE_QUOTE | typeof BACKTICK;
type Lexeme = "code" | "line-comment" | "block-comment" | Quote;

/** Index at which reading ended for want of bytes, or where the delimiter or an unsafe byte stands. */
type Walk = { readonly at: number; readonly end: "input" | "delimiter" | "semicolon" | StopReason };

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array =>
  parts.length === 1 && parts[0] !== undefined ? parts[0] : Buffer.concat(parts);

/**
 * Holds only the statements the handler asks for; rows and everything else go through as views of the
 * input.
 */
export const makeStatementScanner = (
  client: MysqlFamily,
  initial: QuoteRules | StopReason,
  /** Whether the server may read `$$` and `$tag$` as quotes, as MySQL does since 8.1. */
  dollarQuotes: boolean,
  handler: StatementHandler,
) => {
  let phase: Phase = typeof initial === "string" ? "stopped" : "between";
  let stopped: Stopped | undefined = typeof initial === "string" ? { reason: initial, byte: 1 } : undefined;
  /** Whether SQL went through unread, and not just the blanks and comments that end a dump. */
  let passedUnread = false;
  let rules: QuoteRules =
    typeof initial === "string" ? { backslashEscapes: true, ansiQuotes: false } : initial;
  let lexeme: Lexeme = "code";
  let delimiter: Uint8Array = Uint8Array.of(SEMICOLON);
  let atStart = true;
  let lineStart = true;
  /** Whether the client holds text since the last statement that would hide a command for itself. */
  let pending = false;
  let carry: Uint8Array | undefined;
  let held: Uint8Array[] = [];
  let heldLength = 0;
  /** Whether the held statement has a semicolon in code, so that it could be several. */
  let hasSemicolon = false;
  /**
   * Whether a semicolon stops the reading when the client's delimiter is another one: in a statement too
   * long to hold, which may be a program; after `USE`, because MariaDB's client drops what follows the
   * name; and before a delimiter such as `##`, which would read as a comment there.
   */
  let semicolonStops = false;
  /** Whether the client still holds an earlier statement that only the server ends, at a semicolon. */
  let joined = false;
  /** The byte before the current input. */
  let previous = LF;
  /** Bytes consumed before the current input. */
  let consumed = 0;
  /** Where the current statement starts, as an offset in the whole input. */
  let statementStart = 0;
  const stop = (reason: StopReason): void => {
    phase = "stopped";
    stopped = { reason, byte: statementStart + 1 };
  };
  /** Bytes that need a closer look in code; every other byte is skipped in a tight loop. */
  const marks = new Uint8Array(256);
  const prepare = (): void => {
    marks.fill(0);
    for (const byte of [SINGLE_QUOTE, DOUBLE_QUOTE, BACKTICK, BACKSLASH, DASH, HASH, SLASH, AT, SEMICOLON])
      marks[byte] = 1;
    marks[DOLLAR] = dollarQuotes ? 1 : 0;
    marks[delimiter[0] ?? 0] = 1;
  };
  prepare();

  /** Whether `bytes` stand at `index`; `undefined` when the input ends before that is known. */
  const matches = (
    data: Uint8Array,
    index: number,
    bytes: Uint8Array,
    final: boolean,
  ): boolean | undefined => {
    for (let offset = 0; offset < bytes.length; offset += 1) {
      if (index + offset >= data.length) return final ? false : undefined;
      if (data[index + offset] !== bytes[offset]) return false;
    }
    return true;
  };

  /** The comment that opens at `index`, `none`, or `undefined` when more bytes are needed. */
  const commentAt = (
    data: Uint8Array,
    index: number,
    final: boolean,
  ): "none" | "line" | "block" | "version" | "unclear" | undefined => {
    const at = (offset: number): number | undefined => data[index + offset];
    const short = (offset: number): boolean => !final && index + offset >= data.length;
    if (data[index] === HASH) return "line";
    if (data[index] === DASH) {
      if (short(1)) return undefined;
      if (at(1) !== DASH) return "none";
      if (short(2)) return undefined;
      const after = at(2);
      if (after === undefined || isBlank(after)) return "line";
      // Only the server takes any other control byte for a blank.
      return after < 0x20 || after === 0x7f ? "unclear" : "none";
    }
    if (data[index] !== SLASH) return "none";
    if (short(1)) return undefined;
    if (at(1) !== STAR) return "none";
    if (short(2)) return undefined;
    if (at(2) === BANG) return "version";
    if (at(2) !== 0x4d || client !== "mariadb") return "block";
    if (short(3)) return undefined;
    return at(3) === BANG ? "version" : "block";
  };

  /** Index just past the comment `lexeme` names, or -1 when it does not end in `data`. */
  const commentEnd = (data: Uint8Array, from: number): number => {
    if (lexeme === "line-comment") return data.indexOf(LF, from) + 1 || -1;
    for (let star = data.indexOf(STAR, from); star !== -1; star = data.indexOf(STAR, star + 1))
      if (data[star + 1] === SLASH) return star + 2;
    return -1;
  };

  /** The text at `index` as far as `limit`; `undefined` when more bytes are needed. */
  const ahead = (data: Uint8Array, index: number, limit: number, final: boolean): string | undefined =>
    final || index + limit <= data.length ? byteText(data.subarray(index, index + limit)) : undefined;

  /** Reads through a comment. Returns where to go on, keeping a final `*` for the next chunk. */
  const passComment = (data: Uint8Array, from: number, final: boolean): number => {
    const end = commentEnd(data, from);
    if (end !== -1) {
      // A client command has to come first on its line.
      lineStart = lexeme === "line-comment";
      lexeme = "code";
      return end;
    }
    return !final && lexeme === "block-comment" && data.at(-1) === STAR ? data.length - 1 : data.length;
  };

  /**
   * Reads one blank or some of a comment between statements. Returns where to go on, `code` when
   * neither stands at `index`, or `wait` when more bytes are needed.
   */
  const passBlank = (data: Uint8Array, index: number, final: boolean): number | "code" | "wait" => {
    if (inComment()) {
      const end = passComment(data, index, final);
      return end === index ? "wait" : end;
    }
    const byte = data[index] ?? 0;
    if (isBlank(byte)) {
      if (byte === LF) lineStart = true;
      else if (lineStart && byte !== CR) pending = true;
      return index + 1;
    }
    const comment = isLetter(byte) ? "none" : commentAt(data, index, final);
    if (comment === undefined) return "wait";
    if (comment === "line") lexeme = "line-comment";
    else if (comment === "block") {
      lexeme = "block-comment";
      pending = true;
    } else return "code";
    return index + (lexeme === "line-comment" ? 1 : 2);
  };

  /** Set by the readers below when they meet a byte in a quote that cannot be judged. */
  let ambiguous = false;
  const giveUp = (index: number): number => {
    ambiguous = true;
    return index;
  };

  /** Whether the server and the client may read a backslash inside this quote differently. */
  const isUnsafeEscape = (quote: Quote): boolean =>
    // An ANSI_QUOTES identifier has no escapes on the server, but the client still sees one.
    quote === DOUBLE_QUOTE && rules.ansiQuotes;

  /** Reads to just past the closing quote, where a backslash means nothing or cannot be judged. */
  const passLiteral = (data: Uint8Array, from: number, quote: Quote, backslashes: boolean): number => {
    const found = data.indexOf(quote, from);
    const end = found === -1 ? data.length : found;
    if (backslashes) {
      const backslash = data.subarray(from, end).indexOf(BACKSLASH);
      if (backslash !== -1) return giveUp(from + backslash);
    }
    if (found === -1) return end;
    lexeme = "code";
    return end + 1;
  };

  /**
   * Reads to just past the closing quote. Ends past the end of `data` by one byte when a backslash
   * was last. A doubled quote closes and reopens, which ends at the same place.
   */
  const passQuoted = (data: Uint8Array, from: number, quote: Quote): number => {
    const length = data.length;
    let index = from;
    while (index < length) {
      // Most values are short, and a native search costs more than a few steps.
      const near = Math.min(length, index + NEAR);
      while (index < near) {
        const byte = data[index];
        if (byte === quote) {
          lexeme = "code";
          return index + 1;
        }
        if (byte !== BACKSLASH || !rules.backslashEscapes || quote === BACKTICK) index += 1;
        else if (isUnsafeEscape(quote)) return giveUp(index);
        else index += 2;
      }
      if (index >= length) return index;
      if (quote === BACKTICK || !rules.backslashEscapes) return passLiteral(data, index, quote, false);
      if (isUnsafeEscape(quote)) return passLiteral(data, index, quote, true);
      const found = data.indexOf(quote, index);
      const end = found === -1 ? length : found;
      let run = end;
      while (run > index && data[run - 1] === BACKSLASH) run -= 1;
      // An odd run of backslashes escapes the byte after it.
      const escaped = (end - run) % 2 === 1;
      if (!escaped && found !== -1) lexeme = "code";
      if (!escaped) return found === -1 ? length : end + 1;
      index = end + 1;
    }
    return index;
  };

  /** Whether a `$` may open a dollar quote; `undefined` when more bytes are needed. */
  const opensDollarQuote = (data: Uint8Array, index: number, final: boolean): boolean | undefined => {
    const before = index === 0 ? previous : (data[index - 1] ?? 0);
    // After a digit, a name may go on or a number may have ended.
    if (isNameByte(before) && !(before >= 0x30 && before <= 0x39)) return false;
    for (let offset = 1; offset < HEAD_LIMIT; offset += 1) {
      const byte = data[index + offset];
      if (byte === undefined) return final ? false : undefined;
      if (byte === DOLLAR) return true;
      if (!isNameByte(byte)) return false;
    }
    return true;
  };

  const inQuote = (): boolean => typeof lexeme === "number";
  const inComment = (): boolean => lexeme === "line-comment" || lexeme === "block-comment";

  const walk = (data: Uint8Array, from: number, final: boolean): Walk => {
    const length = data.length;
    let index = from;
    while (index < length) {
      if (inComment()) {
        index = passComment(data, index, final);
        if (inComment()) return { at: index, end: "input" };
        continue;
      }
      if (typeof lexeme === "number") {
        index = passQuoted(data, index, lexeme);
        if (ambiguous) return { at: index, end: "ambiguous-quote" };
        if (inQuote()) {
          // A final backslash waits for the byte it escapes.
          return { at: index > length ? (final ? length : length - 1) : index, end: "input" };
        }
        continue;
      }
      while (index < length && marks[data[index] ?? 0] === 0) index += 1;
      if (index >= length) break;
      const byte = data[index];
      if (byte === SINGLE_QUOTE || byte === DOUBLE_QUOTE || byte === BACKTICK) {
        lexeme = byte;
        index += 1;
        continue;
      }
      const ends = matches(data, index, delimiter, final);
      if (ends === undefined) return { at: index, end: "input" };
      if (ends) return { at: index, end: "delimiter" };
      if (byte === BACKSLASH) {
        // `\N` is NULL; any other backslash here starts a client command.
        if (index + 1 >= length && !final) return { at: index, end: "input" };
        if (data[index + 1] !== 0x4e) return { at: index, end: "client-command" };
        index += 2;
      } else if (byte === AT) {
        if (index + 1 >= length && !final) return { at: index, end: "input" };
        if (data[index + 1] === AT) {
          // `@@name` is a setting.
          index += 2;
          continue;
        }
        // After a quote it belongs to an account, as in `'app'@'%'`.
        const before = index === 0 ? previous : data[index - 1];
        const account = before === SINGLE_QUOTE || before === DOUBLE_QUOTE || before === BACKTICK;
        if (phase === "skip" && !account) {
          const text = ahead(data, index + 1, VARIABLE_LIMIT, final);
          if (text === undefined) return { at: index, end: "input" };
          // The client looks for a delimiter such as `go` or `$$` inside a bare name too.
          const [bare = ""] = text.split(byteText(delimiter), 1);
          handler.namesVariable(/^['"`]/u.test(text) ? text : bare);
        }
        index += 1;
      } else if (byte === DOLLAR) {
        const opens = opensDollarQuote(data, index, final);
        if (opens === undefined) return { at: index, end: "input" };
        if (opens) return { at: index, end: "dollar-quote" };
        index += 1;
      } else if (byte === SEMICOLON) {
        // The server ends a statement here even when the client does not.
        if (phase === "skip") return { at: index, end: semicolonStops ? "unknown-statement" : "semicolon" };
        hasSemicolon = true;
        index += 1;
      } else {
        const comment = commentAt(data, index, final);
        if (comment === undefined) return { at: index, end: "input" };
        if (comment === "version" && phase === "skip") {
          // A quote inside a version comment means nothing to a server that skips it.
          const text = ahead(data, index, HEAD_LIMIT, final);
          if (text === undefined) return { at: index, end: "input" };
          const [inert] = INERT_COMMENT.exec(text) ?? [];
          if (inert === undefined || delimiter.some((part) => inert.includes(String.fromCharCode(part))))
            return { at: index, end: "ambiguous-quote" };
          index += inert.length;
          continue;
        }
        if (comment === "unclear") return { at: index, end: "ambiguous-quote" };
        if (comment === "line") lexeme = "line-comment";
        else if (comment === "block") lexeme = "block-comment";
        index += comment === "none" || comment === "line" ? 1 : 2;
      }
    }
    return { at: length, end: "input" };
  };

  let lastWord = "";
  let lastClass = handler.classify(lastWord);
  /**
   * Reads a statement's first word: `version-comment` when one comes first, `name` when it is longer
   * than its letters, empty when no word does, `undefined` when more bytes are needed.
   */
  const firstWord = (data: Uint8Array, from: number, final: boolean): string | undefined => {
    if (data[from] === SLASH && data[from + 1] === STAR) return "version-comment";
    let end = from;
    while (end < from + WORD_LIMIT && isLetter(data[end] ?? 0)) end += 1;
    if (end >= data.length && !final) return undefined;
    // Dumps repeat one kind of statement, so the last word is usually this one too.
    let same = end - from === lastWord.length;
    for (let index = 0; same && index < lastWord.length; index += 1)
      same = lastWord.charCodeAt(index) === ((data[from + index] ?? 0) | 0x20);
    if (!same) {
      lastWord = byteText(data.subarray(from, end)).toLowerCase();
      lastClass = handler.classify(lastWord);
    }
    return end > from && isNameByte(data[end] ?? 0) ? "name" : lastWord;
  };

  /** The short line at `from` if it starts with `/`, else nothing; `undefined` when it goes on. */
  const commentLine = (data: Uint8Array, from: number, final: boolean): Uint8Array | undefined => {
    if (data[from] !== SLASH) return new Uint8Array();
    const head = data.subarray(from, from + LINE_LIMIT);
    const newline = head.indexOf(LF);
    if (newline === -1 && !final && head.length < LINE_LIMIT) return undefined;
    return head.subarray(0, newline + 1);
  };

  /** Handles one line the client takes for itself. Returns its end, or `undefined` to wait for it. */
  const clientLine = (
    data: Uint8Array,
    from: number,
    word: string,
    final: boolean,
  ): number | undefined | "none" => {
    const head = data.subarray(from, from + HEAD_LIMIT);
    const newline = head.indexOf(LF);
    if (newline === -1 && head.length < HEAD_LIMIT && !final) return undefined;
    if (newline === -1 && head.length === HEAD_LIMIT) {
      stop("client-command");
      return from;
    }
    const end = newline === -1 ? data.length : from + newline + 1;
    const line = byteText(data.subarray(from, end));
    // The client runs `USE name` at its line end even without a delimiter. It looks for one in the
    // whole line, a quoted name included.
    if (word === "use") return line.includes(byteText(delimiter)) ? "none" : end;
    const next = /^delimiter[ \t]+([^\s'"`\\]+)/iu.exec(line)?.[1];
    if (next === undefined || next.length > DELIMITER_LIMIT) stop("client-command");
    else {
      delimiter = new Uint8Array(Buffer.from(next, "latin1"));
      prepare();
    }
    return end;
  };

  const push = (input: Uint8Array, final: boolean): ReadonlyArray<Uint8Array> => {
    const output: Uint8Array[] = [];
    const data = carry === undefined ? input : concat([carry, input]);
    carry = undefined;
    /** First byte neither sent nor held. */
    let from = 0;
    let index = 0;
    const send = (end: number): void => {
      if (end > from) output.push(data.subarray(from, end));
      from = end;
    };
    /** Settles the held statement. */
    const settle = (): void => {
      const statement = concat(held.length === 0 ? [new Uint8Array()] : held);
      const settled = handler.settle(statement);
      held = [];
      heldLength = 0;
      if (typeof settled === "string") {
        output.push(statement);
        stop(settled);
        return;
      }
      output.push(...settled.output.filter((bytes) => bytes.length > 0));
      rules = settled.rules;
      prepare();
      phase = "between";
    };
    /** Holds bytes up to `at`, or lets the statement go once it is too long to hold. */
    const hold = (at: number): void => {
      held.push(data.subarray(from, at));
      heldLength += at - from;
      from = at;
      if (heldLength <= HELD_LIMIT) return;
      const statement = concat(held);
      release();
      phase = "skip";
      semicolonStops = true;
      const head = statement.subarray(0, HEAD_LIMIT);
      const reason = hasSemicolon ? "unknown-statement" : handler.passOversized(head);
      if (reason === undefined) return;
      stop(reason);
      // How much of the statement is still to come depends on the chunks.
      passedUnread = true;
    };
    /** Sends the held bytes as they are. */
    const release = (): void => {
      output.push(...held);
      held = [];
      heldLength = 0;
    };
    const wait = (at: number): ReadonlyArray<Uint8Array> => {
      if (phase === "hold") hold(at);
      else send(at);
      if (at > 0) previous = data[at - 1] ?? previous;
      consumed += at;
      if (at < data.length) carry = data.subarray(at);
      return output;
    };

    while (index < data.length) {
      if (atStart) {
        // The client skips one UTF-8 byte order mark.
        const marked = matches(data, index, Uint8Array.of(0xef, 0xbb, 0xbf), final);
        if (marked === undefined) return wait(index);
        const start = marked ? index + 3 : index;
        if (start === data.length && !final) return wait(index);
        const line = commentLine(data, start, final);
        if (line === undefined) return wait(index);
        atStart = false;
        index = start;
        if (handler.dropFirstLine(line)) {
          send(index);
          index += line.length;
          from = index;
          statementStart = consumed + index;
          if (stopped !== undefined) stop(stopped.reason);
        }
        continue;
      }
      if (phase === "stopped") {
        if (passedUnread) return wait(data.length);
        const next = inQuote() ? "code" : passBlank(data, index, final);
        if (next === "wait") return wait(index);
        if (next === "code") passedUnread = true;
        else index = next;
        continue;
      }
      if (phase === "between") {
        if (!inComment()) statementStart = consumed + index;
        if (!inComment() && data[index] === SLASH && lineStart) {
          const line = commentLine(data, index, final);
          if (line === undefined) return wait(index);
          if (handler.isClientLine(line)) {
            index += line.length;
            continue;
          }
        }
        const next = passBlank(data, index, final);
        if (next === "wait") return wait(index);
        if (next !== "code") {
          index = next;
          continue;
        }
        const word = firstWord(data, index, final);
        if (word === undefined) return wait(index);
        if (word === "use") handler.picksDatabase();
        // The client takes no command while it holds SQL.
        if (lineStart && !joined && (word === "delimiter" || word === "use")) {
          const before = delimiter;
          const end = clientLine(data, index, word, final);
          if (end === undefined) return wait(index);
          if (end !== "none") {
            if (pending && stopped === undefined) {
              // With `--comments`, older clients read this line as SQL that goes on from there.
              send(index);
              output.push(before, Uint8Array.of(LF));
              pending = false;
            }
            index = end;
            continue;
          }
        }
        lineStart = false;
        pending = false;
        const action = word === "version-comment" ? "hold" : word === "name" ? "stop" : lastClass;
        if (action === "hold") send(index);
        hasSemicolon = false;
        semicolonStops = (word === "use" && !joined) || delimiter[0] === HASH || delimiter[0] === DASH;
        if (action === "stop") stop("unknown-statement");
        else phase = action;
        continue;
      }
      const { at, end } = walk(data, index, final);
      if (end === "input") return wait(at);
      if (phase === "hold") hold(at);
      lineStart = false;
      joined = end === "semicolon";
      if (end === "semicolon") {
        index = at + 1;
        phase = "between";
        continue;
      }
      if (end !== "delimiter") {
        index = at;
        if (phase === "hold") release();
        // An oversized statement may have stopped the reading before this place.
        if (stopped === undefined) stop(end);
        continue;
      }
      index = at + delimiter.length;
      if (phase === "hold") settle();
      else if (phase === "skip") phase = "between";
    }
    return wait(data.length);
  };

  return {
    push: (chunk: Uint8Array): ReadonlyArray<Uint8Array> => (chunk.length === 0 ? [] : push(chunk, false)),
    end: (): ReadonlyArray<Uint8Array> => {
      const output = [...push(new Uint8Array(), true)];
      if (phase !== "hold") return output;
      const statement = concat(held);
      held = [];
      // The client runs what is left without a delimiter, but not when a quote or comment is open.
      const settled = inQuote() || lexeme === "block-comment" ? undefined : handler.settle(statement);
      const rest = typeof settled === "object" ? settled.output : [statement];
      return [...output, ...rest];
    },
    stopped: (): Stopped | undefined => (passedUnread ? stopped : undefined),
  };
};
