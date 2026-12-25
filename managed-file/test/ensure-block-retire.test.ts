import { expect, test } from "bun:test";
import { ManagedFileError } from "@lando/sdk/errors";
import { type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option } from "effect";
import { composeBlock } from "../src/marker.ts";
import { type TestManagedFileStore, makeTestManagedFileStore } from "./support.ts";

const NOTICE = "Lando rewrites this block from the app's Landofile on every start.";
const BLOCK = composeBlock("#", "dotenv", `# ${NOTICE}\nDB_HOST=database\n`);

const entry = (overrides: Partial<ManagedFile> = {}): ManagedFile => ({
  id: "lando:dotenv:.env",
  owner: "lando:dotenv",
  path: PortablePath.make(".env"),
  mode: "block",
  format: "env",
  marker: "dotenv",
  content: { kind: "structured", data: { DB_HOST: "database" } },
  onConflict: "overwrite",
  ensureBlock: { notice: NOTICE },
  ...overrides,
});
const retireEntry = () => entry({ ensureBlock: { retire: true }, content: { kind: "structured", data: {} } });

const apply = (store: TestManagedFileStore, file: ManagedFile) =>
  Effect.runPromise(Effect.scoped(store.service.apply([file])));

const failure = async (effect: Effect.Effect<unknown, ManagedFileError>): Promise<ManagedFileError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  if (!(error instanceof ManagedFileError)) throw error;
  return error;
};

test.each([
  ["a file with a trailing newline", "USER=1\n", "USER=1\n"],
  // The append rule adds two LFs before the block for content without a final
  // newline, so retiring drops one empty line and the file gains a terminator.
  ["a file without a trailing newline", "USER=1", "USER=1\n"],
  ["an empty file", "", ""],
])("append then retire restores %s", async (_label, original, expected) => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  store.seed(".env", original);
  await apply(store, entry());
  expect(store.read(".env")).toContain("# >>> lando:dotenv >>>");
  const result = await apply(store, retireEntry());
  expect(result.entries[0]?.action).toBe("update");
  expect(store.read(".env")).toBe(expected);
});

test("retire removes the block and its separator but keeps lines after it", async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  store.seed(".env", `USER=1\n\n${BLOCK}\nAFTER=1\n`);
  await apply(store, retireEntry());
  expect(store.read(".env")).toBe("USER=1\nAFTER=1\n");
});

test("retire keeps a file that holds only the block as an empty file", async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  store.seed(".env", `${BLOCK}\n`);
  await apply(store, retireEntry());
  expect(store.read(".env")).toBe("");
});

test.each([
  ["a missing file", null],
  ["a file without the block", "USER=1\n"],
])("retire is a no-op for %s", async (_label, content) => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  if (content !== null) store.seed(".env", content);
  const writes = store.writes();
  const result = await apply(store, retireEntry());
  expect(result.entries[0]?.action).toBe("skip-unchanged");
  expect(store.writes()).toBe(writes);
  expect(store.read(".env")).toBe(content);
});

test("retire fails closed on malformed fences", async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore());
  store.seed(".env", "USER=1\n# >>> lando:dotenv >>>\n");
  const error = await failure(Effect.scoped(store.service.apply([retireEntry()])));
  expect(error.reason).toBe("conflict");
  expect(error.remediation).toContain("Delete the marker lines and any leftover lines of the old block");
  expect(store.read(".env")).toBe("USER=1\n# >>> lando:dotenv >>>\n");
});
