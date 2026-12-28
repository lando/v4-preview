import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { describeFailure } from "@lando/sdk/renderer";
import { Effect, Schema } from "effect";
import { decodeSourceIndex } from "../../src/templates/source-index";

const commit = "a".repeat(40);
const digest = "b".repeat(64);
const integrity = { algorithm: "sha512", hex: "c".repeat(128) } as const;
const gitEntry = {
  name: "example-template",
  kind: "template",
  summary: "A synthetic template",
  locator: { kind: "git", url: "https://example.invalid/project.git", commit },
  runnableDigest: digest,
} as const;
const npmEntry = {
  name: "example-recipe",
  kind: "recipe",
  summary: "A synthetic recipe",
  locator: { kind: "npm", name: "@example/recipe", version: "1.2.3", integrity },
  runnableDigest: digest,
} as const;
const document = (entries: unknown[]) => ({ schemaVersion: 1, entries });
const decode = (value: unknown) => Effect.runPromise(decodeSourceIndex(JSON.stringify(value)));
const failure = (value: unknown) => Effect.runPromise(Effect.flip(decodeSourceIndex(JSON.stringify(value))));

// Keep the publication allowlist independent of what installed readers accept.
// decodeSourceIndex checks the same text for duplicate keys, limits and pin validity.
const PublishedEntry = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["template", "recipe"]),
  summary: Schema.String,
  locator: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("git"),
      url: Schema.String,
      commit: Schema.String,
      subdir: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({
      kind: Schema.Literal("npm"),
      name: Schema.String,
      version: Schema.String,
      integrity: Schema.Struct({ algorithm: Schema.String, hex: Schema.String }),
      subdir: Schema.optionalKey(Schema.String),
    }),
  ]),
  runnableDigest: Schema.String,
});
const checkPublishedFields = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({ schemaVersion: Schema.Literal(1), entries: Schema.Array(PublishedEntry) }),
  ),
  { onExcessProperty: "error" },
);

describe("reviewed source index", () => {
  test("decodes pinned entries and distinguishes lookup outcomes", async () => {
    const index = await decode(document([gitEntry, npmEntry]));
    expect(index.entries).toEqual([gitEntry, npmEntry]);
    expect(index.lookup("example-template")).toEqual({ status: "found", entry: gitEntry });
    expect(index.lookup("example-recipe")).toEqual({ status: "found", entry: npmEntry });
    expect(index.lookup("absent")).toEqual({ status: "missing" });
    for (const name of ["", "Example", "example/name", "index:example", " example"]) {
      expect(index.lookup(name)).toEqual({ status: "invalid-name" });
    }
  });

  test("rejects malformed JSON with a tagged diagnostic", async () => {
    const error = await Effect.runPromise(Effect.flip(decodeSourceIndex("{")));
    expect(error._tag).toBe("SourceIndexDecodeError");
    expect(error.kind).toBe("invalid-json");
    expect(error.message.length).toBeGreaterThan(0);
  });

  test("rejects duplicate JSON members even when one spelling uses an escape", async () => {
    const json = String.raw`{"schemaVersion":1,"entries":[{"name":"example","nam\u0065":"another"}]}`;
    const error = await Effect.runPromise(Effect.flip(decodeSourceIndex(json)));
    expect(error.kind).toBe("invalid-json");
    expect(error.issues).toEqual([
      { path: ["entries", 0, "name"], message: "Duplicate JSON property at line 1, column 49." },
    ]);
  });

  test("strictly checks every object and reports the field without echoing its value", async () => {
    const credentials = "https://user:synthetic-secret@example.invalid/project.git";
    const error = await failure(
      document([{ ...gitEntry, locator: { ...gitEntry.locator, url: credentials } }]),
    );
    expect(error.issues[0]?.path).toEqual(["entries", 0, "locator", "url"]);
    expect(JSON.stringify(error)).not.toContain("synthetic-secret");

    const extra = await failure(
      document([
        {
          ...npmEntry,
          locator: {
            ...npmEntry.locator,
            integrity: { ...integrity, file: "unreviewed" },
          },
        },
      ]),
    );
    expect(extra.issues[0]?.path).toEqual(["entries", 0, "locator", "integrity"]);
    expect(extra.issues[0]?.message).toMatch(/^Unknown JSON property at line 1, column \d+\.$/u);
  });

  test("reports unknown and duplicate member positions without echoing their names", async () => {
    const name = "synthetic\u2028\u202emember";
    const documentWith = (members: string) => `{"schemaVersion":1,"entries":[{\n  ${members}\n}]}`;

    const unknown = await Effect.runPromise(
      Effect.flip(decodeSourceIndex(documentWith(`${JSON.stringify(name)}: 1`))),
    );
    expect(unknown.kind).toBe("invalid-index");
    expect(unknown.issues).toEqual([
      { path: ["entries", 0], message: "Unknown JSON property at line 2, column 3." },
    ]);

    const duplicate = await Effect.runPromise(
      Effect.flip(
        decodeSourceIndex(documentWith(`${JSON.stringify(name)}: 1,\n  ${JSON.stringify(name)}: 2`)),
      ),
    );
    expect(duplicate.kind).toBe("invalid-json");
    expect(duplicate.issues).toEqual([
      { path: ["entries", 0], message: "Duplicate JSON property at line 3, column 3." },
    ]);
    for (const error of [unknown, duplicate]) {
      expect(error.message).not.toMatch(/synthetic|\p{Cf}|\p{Zl}/u);
    }
  });

  test("omits unknown ancestor names from nested parser diagnostics", async () => {
    const name = "foreign\u202eanother";
    for (const nested of [{ known: { more: { deep: {} } } }, { ["x".repeat(65)]: null }]) {
      const error = await failure(document([{ ...gitEntry, [name]: nested }]));
      expect(error.issues[0]?.path).toEqual(["entries", 0]);
      expect(error.issues[0]?.message).toMatch(/line 1, column \d+/u);
      expect(error.message).not.toMatch(/foreign|\p{Cf}/u);
    }
  });

  test("rejects invalid document and entry shapes", async () => {
    for (const value of [
      null,
      [],
      {},
      { schemaVersion: 2, entries: [] },
      { schemaVersion: 1, entries: {} },
      document([null]),
      { ...document([gitEntry]), extra: true },
      document([{ ...gitEntry, extra: true }]),
      document([{ ...gitEntry, name: "Invalid" }]),
      document([{ ...gitEntry, kind: "plugin" }]),
      document([{ ...gitEntry, summary: "" }]),
      document([{ ...gitEntry, runnableDigest: undefined }]),
      document([{ ...gitEntry, runnableDigest: "b".repeat(63) }]),
      document([{ ...gitEntry, runnableDigest: "B".repeat(64) }]),
    ]) {
      const error = await failure(value);
      expect(error._tag).toBe("SourceIndexDecodeError");
      expect(error.kind).toBe("invalid-index");
      expect(error.issues.length).toBeGreaterThan(0);
    }
  });

  test("rejects duplicate names with their location", async () => {
    const error = await failure(document([gitEntry, { ...npmEntry, name: gitEntry.name }]));
    expect(error.kind).toBe("duplicate-name");
    expect(error.issues.some((issue) => issue.path.join(".") === "entries.1.name")).toBe(true);
  });

  test("preserves order and returns immutable, prototype-safe entries", async () => {
    const entry = {
      ...npmEntry,
      name: "constructor",
      locator: { ...npmEntry.locator, version: "2.1.0-beta.2+review.1", subdir: "examples/basic" },
    };
    const index = await decode(document([entry, gitEntry]));
    const found = index.lookup("constructor");
    expect(found.status).toBe("found");
    expect(index.entries.map(({ name }) => name)).toEqual(["constructor", gitEntry.name]);
    if (found.status !== "found" || found.entry.locator.kind !== "npm") throw new Error("Expected npm entry");
    expect(index.entries[0]).toBe(found.entry);
    expect(Reflect.set(found.entry.locator.integrity, "hex", digest)).toBe(false);
    expect(Reflect.set(found.entry.locator, "version", "latest")).toBe(false);
    expect(Reflect.set(found.entry, "runnableDigest", commit)).toBe(false);
    expect(Reflect.set(index.entries, 0, gitEntry)).toBe(false);
    expect(index.lookup("to-string")).toEqual({ status: "missing" });
  });

  test("rejects reserved directory names in either pin, including nested names with extensions", async () => {
    for (const entry of [gitEntry, npmEntry]) {
      for (const subdir of [
        "CON",
        "examples/con.txt",
        "PRN",
        "examples/aUx",
        "NUL.ext",
        "COM1.x.y",
        "lPt9",
      ]) {
        const error = await failure(document([{ ...entry, locator: { ...entry.locator, subdir } }]));
        expect(error.issues[0]?.path).toEqual(["entries", 0, "locator", "subdir"]);
        expect(error.issues[0]?.message).toContain("Windows device names");
      }
      const subdir = "examples/console/com10/lptish";
      const index = await decode(document([{ ...entry, locator: { ...entry.locator, subdir } }]));
      expect(index.entries[0]?.locator.subdir).toBe(subdir);
    }
  });

  test("checks the UTF-8 byte budget before JSON validation", async () => {
    const json = JSON.stringify(document([{ ...gitEntry, summary: "é".repeat(256) }]));
    const exact = json + " ".repeat(1_048_576 - Buffer.byteLength(json, "utf8"));
    expect((await Effect.runPromise(decodeSourceIndex(exact))).entries).toHaveLength(1);

    const overflow = `${exact} `;
    expect(overflow.length).toBeLessThan(1_048_576);
    const error = await Effect.runPromise(Effect.flip(decodeSourceIndex(overflow)));
    expect(error.issues).toEqual([
      { path: [], message: "Expected a JSON document of at most 1048576 UTF-8 bytes." },
    ]);
  });

  test("checks entry count and summary length at their inclusive limits", async () => {
    const entries = Array.from({ length: 512 }, (_, i) => ({ ...gitEntry, name: `sample-${i}` }));
    expect((await decode(document(entries))).entries).toHaveLength(512);
    expect((await failure(document([...entries, null]))).issues).toEqual([
      { path: ["entries"], message: "Expected at most 512 entries." },
    ]);

    const summary = "🌱".repeat(256);
    expect((await decode(document([{ ...gitEntry, summary }]))).entries[0]?.summary).toBe(summary);
    const error = await failure(document([{ ...gitEntry, summary: `${summary}x` }]));
    expect(error.issues[0]?.path).toEqual(["entries", 0, "summary"]);
    expect(error.issues[0]?.message).toBe("Expected a summary of at most 512 UTF-16 code units.");
  });

  test("bounds diagnostics deterministically for many bad fields and oversized property names", async () => {
    const entries = Array.from({ length: 32 }, (_, i) => ({
      ...gitEntry,
      name: `sample-${i}`,
      summary: "",
      runnableDigest: "invalid",
    }));
    const error = await failure(document(entries));
    expect(error.issues).toHaveLength(1);
    expect(error.issues[0]?.path).toEqual(["entries", 0, "summary"]);
    expect((await failure(document(entries))).toJSON()).toEqual(error.toJSON());

    const key = "x".repeat(64);
    expect((await failure(document([{ ...gitEntry, [key]: true }]))).issues[0]?.path).toEqual(["entries", 0]);
    const overlong = `${key}x`;
    const memberError = await failure(document([{ ...gitEntry, [overlong]: true }]));
    expect(memberError.issues).toHaveLength(1);
    expect(memberError.issues[0]?.path).toEqual(["entries", 0]);
    expect(memberError.issues[0]?.message).toContain("at most 64 UTF-16 code units");
    expect(describeFailure(taggedErrorJson(memberError)).issueLines.join("\n")).toMatch(
      /entries\[0\]:.*at most 64 UTF-16 code units/,
    );
    expect(JSON.stringify(memberError)).not.toContain(overlong);
  });

  test("rejects mutable pins, unsafe locations and invalid integrity", async () => {
    for (const locator of [
      { ...gitEntry.locator, commit: "main" },
      { ...gitEntry.locator, commit: commit.slice(0, 12) },
      { ...gitEntry.locator, url: "https://user:secret@example.invalid/project.git" },
      { ...gitEntry.locator, url: "https://example.invalid/project.git?token=secret" },
      { ...gitEntry.locator, url: "http://example.invalid/project.git" },
      { ...gitEntry.locator, url: "https:///example.invalid/project.git" },
      { ...gitEntry.locator, url: "https://example.invalid/a/../project.git" },
      { ...gitEntry.locator, url: "https://example.invalid/a/%2E%2E/project.git" },
      { ...gitEntry.locator, subdir: "../outside" },
      { ...gitEntry.locator, subdir: "nested\\outside" },
      { ...gitEntry.locator, subdir: "nested//outside" },
      { ...npmEntry.locator, name: "node_modules" },
      { ...npmEntry.locator, version: "latest" },
      { ...npmEntry.locator, version: "^1.2.3" },
      { ...npmEntry.locator, version: "v1.2.3" },
      { ...npmEntry.locator, version: "1.2" },
      { ...npmEntry.locator, integrity: undefined },
      { ...npmEntry.locator, integrity: { algorithm: "sha512", hex: "abc" } },
    ]) {
      const error = await failure(document([{ ...gitEntry, locator }]));
      expect(error._tag).toBe("SourceIndexDecodeError");
      expect(error.kind).toBe("invalid-index");
      expect(error.issues.length).toBeGreaterThan(0);
    }
  });

  test("publication accepts the v1 fields for Git and npm", () => {
    expect(checkPublishedFields(JSON.stringify(document([gitEntry, npmEntry])))._tag).toBe("Success");
  });

  test.each([
    ["unsupported version", { schemaVersion: 2, entries: [gitEntry] }],
    ["document field", { ...document([gitEntry]), description: "Catalog" }],
    ["entry field", document([{ ...gitEntry, description: "Example" }])],
    ["metadata", document([{ ...gitEntry, metadata: { description: "Example" } }])],
    ["Git locator typo", document([{ ...gitEntry, locator: { ...gitEntry.locator, subdr: "example" } }])],
    ["npm locator typo", document([{ ...npmEntry, locator: { ...npmEntry.locator, subdr: "example" } }])],
    [
      "integrity field",
      document([
        { ...npmEntry, locator: { ...npmEntry.locator, integrity: { ...integrity, note: "Example" } } },
      ]),
    ],
  ] as const)("publication rejects %s", (_, value) => {
    expect(checkPublishedFields(JSON.stringify(value))._tag).toBe("Failure");
  });

  test("published index uses only reviewed fields and summaries match template titles", async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const bytes = await Bun.file(join(root, "source-index.json")).bytes();
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const index = await Effect.runPromise(decodeSourceIndex(json));
    expect(checkPublishedFields(json)._tag).toBe("Success");
    const titles: Record<string, unknown> = {};
    const summaries: Record<string, string> = {};
    for (const { name, summary, locator } of index.entries) {
      if (locator.kind !== "git" || locator.url !== "https://github.com/lando/v4-preview.git") continue;
      const manifest = join(root, locator.subdir ?? "", "template.yml");
      if (!existsSync(manifest)) continue;
      const { title } = Bun.YAML.parse(await Bun.file(manifest).text()) as { readonly title: unknown };
      titles[name] = title;
      summaries[name] = summary;
    }
    expect(Object.keys(summaries)).not.toEqual([]);
    expect(summaries as Record<string, unknown>).toEqual(titles);
  });
});

describe("v1 display metadata", () => {
  const metadata = {
    description: "Display only",
    name: "another",
    summary: "Other title",
    runnableDigest: "Ignored",
    ["k".repeat(64)]: "🌱".repeat(256),
  };
  const entry = { ...gitEntry, metadata };
  const rejectJson = (json: string) => Effect.runPromise(Effect.flip(decodeSourceIndex(json)));

  test("discards display fields before lookup while publication stays strict", async () => {
    const typo = document([{ ...npmEntry, metadata: { descripton: "Example" } }]);
    expect(checkPublishedFields(JSON.stringify(typo))._tag).toBe("Failure");
    const json = JSON.stringify(document([entry, { ...npmEntry, metadata }]));
    expect(checkPublishedFields(json)._tag).toBe("Failure");
    const original = await decode(document([gitEntry, npmEntry]));
    const extended = await Effect.runPromise(decodeSourceIndex(json));
    expect(extended.entries).toStrictEqual(original.entries);
    for (const name of [gitEntry.name, npmEntry.name, "absent", "Invalid"]) {
      expect(extended.lookup(name)).toStrictEqual(original.lookup(name));
    }
    expect(extended.entries.every(Object.isFrozen)).toBe(true);
    expect((await decode(document([gitEntry, { ...npmEntry, metadata }]))).entries).toEqual(original.entries);
  });

  test("rejects malformed metadata without echoing keys or values", async () => {
    for (const value of [
      null,
      [],
      "text",
      { note: 1 },
      { note: [] },
      { note: {} },
      { note: " " },
      { note: "x".repeat(513) },
      { syntheticKey: "syntheticValue\n" },
    ]) {
      const error = await failure(document([gitEntry, { ...npmEntry, metadata: value }]));
      expect(error.kind).toBe("invalid-index");
      expect(JSON.stringify(error)).not.toContain("synthetic");
    }
  });

  test("applies key and depth limits inside metadata before checking display text", async () => {
    const overlong = await failure(document([{ ...entry, metadata: { ["x".repeat(65)]: "text" } }]));
    expect(overlong.issues[0]?.message).toContain("at most 64 UTF-16 code units");
    const deep = await failure(document([{ ...entry, metadata: { syntheticKey: { child: {} } } }]));
    expect(deep.issues[0]?.message).toContain("Unexpected nested JSON");
    expect(JSON.stringify(deep)).not.toContain("syntheticKey");
  });

  test("checks original bytes and escaped duplicate members before discarding metadata", async () => {
    const json = JSON.stringify(document([entry]));
    const duplicate = json.replace('"description":', String.raw`"descripti\u006fn":"Example","description":`);
    const error = await rejectJson(duplicate);
    expect(error.kind).toBe("invalid-json");
    expect(JSON.stringify(error)).not.toContain("description");
    const exact = json.padEnd(json.length + 1_048_576 - Buffer.byteLength(json));
    expect((await Effect.runPromise(decodeSourceIndex(exact))).entries).toEqual([gitEntry]);
    expect((await rejectJson(`${exact} `)).issues[0]?.message).toContain("UTF-8 bytes");
  });

  test("keeps the rest of the document closed and all pin checks mandatory", async () => {
    for (const value of [
      { schemaVersion: 2, entries: [entry] },
      { ...document([entry]), metadata },
      document([{ ...entry, description: "Flat" }]),
      document([{ ...entry, runnableDigest: "short" }]),
      document([{ ...entry, locator: { ...gitEntry.locator, metadata } }]),
      document([{ ...entry, locator: { ...gitEntry.locator, commit: "main" } }]),
      ...[
        { ...npmEntry.locator, version: "latest" },
        { ...npmEntry.locator, integrity: { ...integrity, hex: "short" } },
        { ...npmEntry.locator, integrity: { ...integrity, note: "Extra" } },
      ].map((locator) => document([{ ...npmEntry, metadata, locator }])),
    ]) {
      expect((await failure(value)).kind).toBe("invalid-index");
    }
    expect((await failure(document([entry, gitEntry]))).kind).toBe("duplicate-name");
    const many = Array.from({ length: 513 }, (_, i) => ({ ...entry, name: `sample-${i}` }));
    expect((await failure(document(many))).issues[0]?.message).toContain("512 entries");
  });
});
