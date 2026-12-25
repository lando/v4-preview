import { expect, test } from "bun:test";
import { join } from "node:path";
import { appendBlock, locateBlockSpan, normalizeBlockText, spliceBlock } from "@lando/managed-file/marker";

// The Go helper and this TypeScript writer must agree byte for byte on how a seed
// and one Lando block compose, so `lando create-project` and `lando start` cannot
// produce two different `.env` files. The fixture is shared by both test suites.

const contractPath = join(import.meta.dirname, "../../container-helper/testdata/dotenv-block-contract.json");

interface ContractCase {
  readonly name: string;
  readonly seed: string;
  readonly stub: string;
  readonly expected: string;
}

interface Contract {
  readonly open: string;
  readonly close: string;
  readonly cases: ReadonlyArray<ContractCase>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const contract = (value: unknown): Contract => {
  if (!isRecord(value) || typeof value.open !== "string" || typeof value.close !== "string")
    throw new Error("dotenv contract must carry open and close fence lines");
  if (!Array.isArray(value.cases)) throw new Error("dotenv contract must carry cases");
  const cases = value.cases.map((entry): ContractCase => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      typeof entry.seed !== "string" ||
      typeof entry.stub !== "string" ||
      typeof entry.expected !== "string"
    )
      throw new Error("each dotenv contract case must carry name, seed, stub, and expected strings");
    return { name: entry.name, seed: entry.seed, stub: entry.stub, expected: entry.expected };
  });
  return { open: value.open, close: value.close, cases };
};

const parsed = contract(await Bun.file(contractPath).json());

// The stub's bytes without its final terminator; a CRLF stub keeps its trailing "\r".
const blockOf = (stub: string): string => stub.replace(/\n$/u, "");

test("the shared fences are the ones the marker module renders", () => {
  const [first] = parsed.cases;
  if (first === undefined) throw new Error("dotenv contract must carry at least one case");
  const lines = blockOf(first.stub).split("\n");
  expect(lines[0]?.replace(/\r$/u, "")).toBe(parsed.open);
  expect(lines.at(-1)?.replace(/\r$/u, "")).toBe(parsed.close);
});

for (const { name, seed, stub, expected } of parsed.cases) {
  test(`reproduces the ${name} contract case`, () => {
    const raw = blockOf(stub);
    const block = raw.replace(/\r$/u, "");
    // The stub is exactly one well-formed block; CRLF and LF spell the same block.
    const span = locateBlockSpan("#", "dotenv", stub);
    expect(span.kind).toBe("found");
    if (span.kind !== "found") throw new Error("contract stub must hold one block");
    expect(normalizeBlockText(span.text)).toBe(normalizeBlockText(block));
    // Re-splicing the stub's own bytes is a byte-for-byte no-op.
    expect(spliceBlock(stub, span, raw)).toBe(stub);
    // Composing the seed with the block matches what the Go helper writes.
    expect(appendBlock(seed, raw)).toBe(expected);
    // A fence-only file never gains a second copy of the block.
    expect(appendBlock("", raw)).toBe(stub);
  });
}
