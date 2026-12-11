import { expect, test } from "bun:test";
import type { ManagedFile } from "@lando/sdk/schema";
import { PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { encode } from "../src/codecs.ts";
import { composeBlock, locateBlockSpan, normalizeBlockText } from "../src/marker.ts";
import { makeTestManagedFileStore } from "./support.ts";

// A deterministic seeded generator of project files. The property under test is
// the byte-preservation contract of the ensured-block writer: only the fenced
// region may change, a second apply is a no-op, and the block decodes to the
// desired values.

const mulberry32 = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

const pick = <T>(random: () => number, values: ReadonlyArray<T>): T => {
  const value = values[Math.floor(random() * values.length)];
  if (value === undefined) throw new Error("pick from an empty list");
  return value;
};

const randomLine = (random: () => number, index: number): string =>
  pick(random, [
    `KEY_${index}=value_${index}`,
    `# a comment ${index}`,
    "",
    `QUOTED_${index}=two words # not a comment`,
    `DOLLAR_${index}=cost $5`,
    `PATH_${index}=/usr/local/bin`,
  ]);

const NOTICE = "Lando rewrites this block from the app's Landofile on every start.";
const DESIRED = { DB_HOST: "database", DB_PORT: "3306", MOTD: "hello $world" } as const;

const entry: ManagedFile = {
  id: "lando:dotenv:.env",
  owner: "lando:dotenv",
  path: PortablePath.make(".env"),
  mode: "block",
  format: "env",
  marker: "dotenv",
  content: { kind: "structured", data: DESIRED },
  onConflict: "overwrite",
  ensureBlock: { notice: NOTICE },
};

const block = composeBlock("#", "dotenv", `# ${NOTICE}\n${Effect.runSync(encode("env", DESIRED))}`);

const outsideOf = (content: string): string => {
  const span = locateBlockSpan("#", "dotenv", content);
  if (span.kind !== "found") return content;
  return `${content.slice(0, span.start)}${content.slice(span.end)}`;
};

const blockOf = (content: string): string => {
  const span = locateBlockSpan("#", "dotenv", content);
  if (span.kind !== "found") throw new Error("expected one well-formed block");
  return span.text;
};

const decodeEnvBlock = (text: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const rawLine of text.split("\n").slice(1, -1)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const raw = line.slice(eq + 1);
    result[line.slice(0, eq)] =
      raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw;
  }
  return result;
};

const generatedFile = (random: () => number): string => {
  const lineCount = Math.floor(random() * 9);
  const lines = Array.from({ length: lineCount }, (_, index) => randomLine(random, index));
  const eol = random() < 0.5 ? "\r\n" : "\n";
  const body = lines.join(eol);
  const trailing = random() < 0.8 ? eol : "";
  const bom = random() < 0.3 ? "\uFEFF" : "";
  const content = `${bom}${body}${trailing}`;
  if (random() >= 0.5) return content;
  // Place a stale Lando block at a random line boundary.
  const pieces = content.split(/\r?\n/u);
  const position = Math.floor(random() * (pieces.length + 1));
  const stale = composeBlock("#", "dotenv", `# ${NOTICE}\nDB_HOST=stale\nDB_PORT=1`);
  pieces.splice(position, 0, stale);
  return pieces.join(eol);
};

const applyEntry = async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  return store;
};

test("ensured blocks preserve every byte outside the fence across 500 generated files", async () => {
  const random = mulberry32(0x5eed);
  for (let index = 0; index < 500; index += 1) {
    const original = generatedFile(random);
    const store = await applyEntry();
    store.seed(".env", original);
    const first = await Effect.runPromise(Effect.scoped(store.service.apply([entry])));
    const written = store.read(".env");
    if (written === null) throw new Error(`case ${index}: .env disappeared`);
    // (a) Only the fenced region may change. When the original had no block the
    // writer appends, so the original bytes are a prefix and only separator
    // newlines may follow them.
    const outside = outsideOf(written);
    if (locateBlockSpan("#", "dotenv", original).kind === "found") {
      expect({ index, outside }).toEqual({ index, outside: outsideOf(original) });
    } else {
      const rest = outside.slice(original.length);
      expect({ index, prefix: outside.slice(0, original.length) }).toEqual({
        index,
        prefix: original,
      });
      expect({ index, separator: /^[\r\n]*$/u.test(rest) }).toEqual({ index, separator: true });
    }
    // (c) The block decodes to exactly the desired values.
    expect({ index, values: decodeEnvBlock(blockOf(written)) }).toEqual({
      index,
      values: { ...DESIRED },
    });
    // (b) A second apply is a no-op that writes nothing.
    const writes = store.writes();
    const second = await Effect.runPromise(Effect.scoped(store.service.apply([entry])));
    expect({ index, action: second.entries[0]?.action }).toEqual({ index, action: "skip-unchanged" });
    expect({ index, writes: store.writes() }).toEqual({ index, writes });
    // The located block is EOL-normalized stable and the file kept its BOM.
    expect({ index, block: normalizeBlockText(blockOf(store.read(".env") ?? "")) }).toEqual({
      index,
      block: normalizeBlockText(block),
    });
    if (original.startsWith("\uFEFF")) {
      expect({ index, bom: (store.read(".env") ?? "").startsWith("\uFEFF") }).toEqual({ index, bom: true });
    }
    expect(first.entries[0]?.action === "create" || first.entries[0]?.action === "update").toBe(true);
  }
});

test("append then retire restores a generated block-free file", async () => {
  const random = mulberry32(0xc0ffee);
  const retireEntry: ManagedFile = {
    ...entry,
    content: { kind: "structured", data: {} },
    ensureBlock: { retire: true },
  };
  let checked = 0;
  for (let index = 0; index < 500 && checked < 100; index += 1) {
    const original = generatedFile(random);
    if (locateBlockSpan("#", "dotenv", original).kind !== "absent") continue;
    checked += 1;
    const store = await applyEntry();
    store.seed(".env", original);
    await Effect.runPromise(Effect.scoped(store.service.apply([entry])));
    expect(locateBlockSpan("#", "dotenv", store.read(".env") ?? "").kind).toBe("found");
    const result = await Effect.runPromise(Effect.scoped(store.service.apply([retireEntry])));
    expect({ index, action: result.entries[0]?.action }).toEqual({ index, action: "update" });
    const expected = original === "" || original.endsWith("\n") ? original : `${original}\n`;
    expect({ index, bytes: store.read(".env") }).toEqual({ index, bytes: expected });
  }
  expect(checked).toBeGreaterThan(0);
});
