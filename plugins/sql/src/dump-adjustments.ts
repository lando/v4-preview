import type { DumpAdjustment } from "./schemas.ts";

const adjustmentKinds = ["sandbox-line", "definer", "replication"] as const satisfies ReadonlyArray<
  DumpAdjustment["kind"]
>;
type DumpAdjustmentKind = (typeof adjustmentKinds)[number];

export interface DumpAdjuster {
  /** Feeds the next chunk; returns adjusted bytes ready to emit, possibly none. */
  readonly push: (chunk: Uint8Array) => ReadonlyArray<Uint8Array>;
  /** Ends the input; returns any bytes still held. */
  readonly end: () => ReadonlyArray<Uint8Array>;
  /** Whether any rule has fired so far. */
  readonly changed: () => boolean;
  /** Fired rules with nonzero counts, in sandbox-line, definer, replication order. */
  readonly adjustments: () => ReadonlyArray<DumpAdjustment>;
}

// Every rule decides within this many bytes of a line start; longer lines are judged on this head.
const HEAD_LIMIT = 1024;
const LF = 0x0a;
const CR = 0x0d;
const SEMICOLON = 0x3b;

const sandbox = /^\/\*M?!999999\\- enable the sandbox mode \*\/ ?\r?\n$/;
const replication = /^SET[ \t]+@@(?:SESSION\.SQL_LOG_BIN|GLOBAL\.GTID_PURGED)(?=[ \t=;\r\n]|$)/i;

const accountPart = String.raw`(?:\x60(?:\x60\x60|[^\x60\r\n])*\x60|'(?:''|\\[^\r\n]|[^'\\\r\n])*'|[A-Za-z0-9_$.%:-]+)`;
const account = String.raw`(?:${accountPart}@${accountPart}|CURRENT_USER(?:\(\))?)`;
const definer = [
  new RegExp(String.raw`^(\/\*!\d{5}[ \t]+)DEFINER=${account}[ \t]+(?=SQL[ \t]+SECURITY\b)`, "i"),
  new RegExp(
    String.raw`^(\/\*!\d{5}[ \t]+CREATE\*\/[ \t]+)\/\*!\d{5}[ \t]+DEFINER=${account}\*\/[ \t]+`,
    "i",
  ),
  new RegExp(
    String.raw`^(CREATE[ \t]+(?:OR[ \t]+REPLACE[ \t]+)?(?:ALGORITHM=\w+[ \t]+)?)DEFINER=${account}[ \t]+`,
    "i",
  ),
] as const;

type Mode = "line-start" | "head" | "pass" | "replication" | "after-semicolon" | "after-cr";

/** Appends `bytes`, widening the last view instead when it continues that view's buffer. */
const emit = (output: Uint8Array[], bytes: Uint8Array): void => {
  if (bytes.length === 0) return;
  const last = output.at(-1);
  if (last?.buffer === bytes.buffer && last.byteOffset + last.length === bytes.byteOffset) {
    output[output.length - 1] = new Uint8Array(last.buffer, last.byteOffset, last.length + bytes.length);
    return;
  }
  output.push(bytes);
};

/**
 * Edits a MySQL or MariaDB dump on its way to a client that runs as the app user, judging each line
 * by its first bytes only and passing every other byte through unchanged:
 * - `sandbox-line`: the line `mariadb-dump` writes first since MariaDB 10.5.25, 10.6.18, 10.11.8,
 *   11.0.6, 11.1.5, 11.2.4, and 11.4.2 (`/*!` form, later releases `/*M!`). Only MariaDB clients from
 *   those releases on read its `\-` command; the import client restricts itself with an option instead.
 * - `replication`: `SET @@SESSION.SQL_LOG_BIN` and `SET @@GLOBAL.GTID_PURGED` statements, which need
 *   administrator privileges and mean nothing to a database that never replicates.
 * - `definer`: `DEFINER=` clauses at the head of view, trigger, routine, and event definitions, so the
 *   importing user owns those objects instead of an account that needs SUPER to name and may not exist.
 */
export const makeMysqlDumpAdjuster = (): DumpAdjuster => {
  const counts: Record<DumpAdjustmentKind, number> = { "sandbox-line": 0, definer: 0, replication: 0 };
  const held = new Uint8Array(HEAD_LIMIT);
  let heldLength = 0;
  let firstLine = true;
  let mode: Mode = "line-start";

  const consumeReplication = (chunk: Uint8Array, start: number, output: Uint8Array[]): number => {
    let offset = start;
    if (mode === "replication") {
      const semicolon = chunk.indexOf(SEMICOLON, offset);
      if (semicolon === -1) return chunk.length;
      offset = semicolon + 1;
      mode = "after-semicolon";
    }
    if (mode === "after-semicolon" && chunk[offset] === CR) {
      offset += 1;
      mode = "after-cr";
    }
    if (offset === chunk.length) return offset;
    if (chunk[offset] === LF) {
      mode = "line-start";
      return offset + 1;
    }
    if (mode === "after-cr") emit(output, Uint8Array.of(CR));
    mode = "pass";
    return offset;
  };

  /** Applies the rules to a line head that ends the line (`complete`) or reached HEAD_LIMIT. */
  const settleHead = (head: Uint8Array, output: Uint8Array[], complete: boolean) => {
    // Match with one code unit per byte so the offsets also index the original bytes.
    const text = String.fromCharCode(...head);
    const leading = firstLine;
    firstLine = false;
    const afterHead: Mode = complete ? "line-start" : "pass";
    mode = afterHead;
    if (leading && sandbox.test(text)) {
      counts["sandbox-line"] += 1;
      return;
    }
    if (replication.test(text)) {
      counts.replication += 1;
      mode = "replication";
      const tail = consumeReplication(head, 0, output);
      if (tail < head.length) {
        emit(output, head.subarray(tail));
        mode = afterHead;
      }
      return;
    }
    for (const pattern of definer) {
      const match = pattern.exec(text);
      const prefix = match?.[1];
      if (match && prefix !== undefined) {
        counts.definer += 1;
        emit(output, head.subarray(0, prefix.length));
        emit(output, head.subarray(match[0].length));
        return;
      }
    }
    emit(output, head);
  };

  return {
    push: (chunk) => {
      const output: Uint8Array[] = [];
      let offset = 0;
      while (offset < chunk.length) {
        switch (mode) {
          case "line-start": {
            const byte = chunk[offset];
            // Every rule matches a line starting with `/`, `C`, or `S`; other lines pass straight through.
            if (byte === 0x2f || byte === 0x43 || byte === 0x63 || byte === 0x53 || byte === 0x73) {
              mode = "head";
            } else {
              firstLine = false;
              mode = "pass";
            }
            break;
          }
          case "head": {
            const window = chunk.subarray(offset, offset + HEAD_LIMIT - heldLength);
            const lf = window.indexOf(LF);
            const part = lf === -1 ? window : window.subarray(0, lf + 1);
            offset += part.length;
            if (lf === -1 && heldLength + part.length < HEAD_LIMIT) {
              held.set(part, heldLength);
              heldLength += part.length;
              break;
            }
            if (heldLength === 0) {
              settleHead(part, output, lf !== -1);
            } else {
              held.set(part, heldLength);
              settleHead(held.slice(0, heldLength + part.length), output, lf !== -1);
              heldLength = 0;
            }
            break;
          }
          case "pass": {
            const lf = chunk.indexOf(LF, offset);
            const stop = lf === -1 ? chunk.length : lf + 1;
            emit(output, chunk.subarray(offset, stop));
            offset = stop;
            if (lf !== -1) mode = "line-start";
            break;
          }
          case "replication":
          case "after-semicolon":
          case "after-cr":
            offset = consumeReplication(chunk, offset, output);
            break;
          default:
            mode satisfies never;
        }
      }
      return output;
    },
    end: () => {
      const output: Uint8Array[] = [];
      if (heldLength > 0) {
        settleHead(held.slice(0, heldLength), output, false);
        heldLength = 0;
      }
      if (mode === "after-cr") emit(output, Uint8Array.of(CR));
      mode = "line-start";
      return output;
    },
    changed: () => adjustmentKinds.some((kind) => counts[kind] > 0),
    adjustments: () =>
      adjustmentKinds.flatMap((kind) => (counts[kind] > 0 ? [{ kind, count: counts[kind] }] : [])),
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
