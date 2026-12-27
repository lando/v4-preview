import { expect, mock, test } from "bun:test";
import {
  YamlReadError,
  type YamlReadLimits,
  type YamlSpan,
  LANDOFILE_YAML_POLICY as landofile,
  PLAIN_YAML_POLICY as plain,
  readYamlDocument,
  yamlChild,
  yamlDocumentValue,
  yamlLine,
} from "@lando/sdk/yaml";

test("a padded item ends after its last scalar data, including keep-chomp blank lines", () => {
  const text = "\ufeffitems:\r\n  -   run: |+ # header\r\n        # data\r\n\r\n# standalone\r\n";
  const doc = readYamlDocument(text, landofile);
  const list = yamlChild(doc.root, "items")?.value;
  if (list?.kind !== "sequence" || list.style !== "block") throw new Error("Expected a block sequence");
  const item = list.items[0];
  if (!item) throw new Error("Missing item");
  const run = yamlChild(item.value, "run")?.value;
  if (run?.kind !== "scalar" || run.style !== "literal") throw new Error("Expected literal");
  const slice = (s: YamlSpan) => text.slice(s.start, s.end);
  expect(slice(item.marker)).toBe("-   ");
  expect(slice(run.header)).toBe("|+");
  expect(slice(run.content)).toBe("        # data\r\n\r\n");
  expect(run.value).toBe("# data\n\n");
  expect([run.end, item.value.end, list.end, doc.root.end]).toEqual(
    Array(4).fill(text.indexOf("# standalone")),
  );
  expect(yamlLine(doc, 1)).toEqual({ number: 1, start: 1, contentEnd: 7, end: 9 });
});

test.each(["|", ">"])("%s ends before a tab-only separator at a dedent or EOF", (header) => {
  for (const tail of ["\ny: 1", ""]) {
    const text = `x: ${header}\n  a\n\t${tail}`;
    const doc = readYamlDocument(text, plain);
    expect(yamlDocumentValue(doc)).toEqual(tail ? { x: "a\n", y: 1 } : { x: "a\n" });
    expect(yamlChild(doc.root, "x")?.value.end).toBe(text.indexOf("\t"));
  }
});

test("keep chomping retains blank lines before the tab-only separator but none after it", () => {
  const text = "x: |+\n  a\n\n\t\n\n\ny: 1";
  expect(yamlDocumentValue(readYamlDocument(text, plain))).toEqual({ x: "a\n\n", y: 1 });
});

test("explicit long keys and next-line flow lists retain both physical comment sites", () => {
  const key = "k".repeat(1025);
  const text = `? ${key}\n: # key line\n  [one, two] # value line\n`;
  const doc = readYamlDocument(text, landofile);
  const entry = doc.root.entries[0];
  if (!entry?.explicit) throw new Error("Expected explicit entry");
  expect(text.slice(entry.explicit.start, entry.explicit.end)).toBe("? ");
  expect(text.slice(entry.keySpan.start, entry.keySpan.end)).toBe(key);
  expect(text.slice(entry.colon, yamlLine(doc, entry.colon).contentEnd)).toBe(" # key line");
  expect(text.slice(entry.value.start, entry.value.end)).toBe("[one, two]");
  expect(text.slice(entry.value.end, yamlLine(doc, entry.value.end).contentEnd)).toBe(" # value line");
  expect(yamlChild(entry.value, 1)?.value).toMatchObject({ kind: "scalar", value: "two" });
});

test("anchors locate the item, tagged wrapper and payload independently", () => {
  const text = "items:\n  - &item\n    key: v\nwrapped: &outer !override &inner [42]\nx: *outer\ny: *inner";
  const doc = readYamlDocument(text, landofile);
  const item = yamlChild(doc.root.entries[0]?.value ?? doc.root, 0)?.value;
  const tagged = doc.anchors.get("outer");
  if (!item?.anchor || tagged?.kind !== "tagged" || !tagged.anchor || !tagged.payload?.anchor)
    throw new Error("Missing properties");
  const slice = (s: YamlSpan) => text.slice(s.start, s.end);
  expect([item.anchor, tagged.anchor, tagged.tagSpan, tagged.payload.anchor].map(slice)).toEqual([
    "&item",
    "&outer",
    "!override",
    "&inner",
  ]);
  expect(slice(item)).toBe("&item\n    key: v");
  expect(yamlDocumentValue(doc, { tag: (_, payload) => ({ replacement: payload }) })).toEqual({
    items: [{ key: "v" }],
    wrapped: { replacement: [42] },
    x: { replacement: [42] },
    y: [42],
  });
});

const problem = (text: string, limits?: YamlReadLimits) => {
  try {
    yamlDocumentValue(readYamlDocument(text, landofile, limits));
  } catch (e) {
    if (e instanceof YamlReadError) return e.problem;
    throw e;
  }
  throw new Error("Expected read failure");
};
test("an empty root flow mapping retains its span without expanding the document", () => {
  const text = "\ufeff# local settings\r\n{ } # keep\r\n";
  const doc = readYamlDocument(text, plain);
  expect(doc.root.style).toBe("flow");
  expect(text.slice(doc.root.start, doc.root.end)).toBe("{ }");
  expect(yamlDocumentValue(doc)).toEqual({});
});
test("a populated flow mapping at the root reports the opener without authored content", () => {
  expect(problem('# header\n{name: "private # value"} # trailing')).toEqual({
    code: "flow",
    form: "root-mapping",
    opener: "{",
    at: { line: 2, column: 1 },
  });
});
test("root flow handling reaches value hooks only for projected fields", () => {
  const hooks = {
    plainScalar: mock((spelling: string) => spelling),
    tag: mock((_name: string, value: unknown) => ({ value })),
  };
  const project = (text: string) => yamlDocumentValue(readYamlDocument(text, landofile), hooks);
  expect(project("{}")).toEqual({});
  expect(() => project("{name: shop}")).toThrow(YamlReadError);
  expect(hooks.plainScalar).not.toHaveBeenCalled();
  expect(hooks.tag).not.toHaveBeenCalled();

  expect(project("outer: !override {count: 7}")).toEqual({ outer: { value: { count: "7" } } });
  expect(hooks.plainScalar).toHaveBeenCalledWith("7", ["outer", "count"]);
  expect(hooks.tag).toHaveBeenCalledTimes(1);
});
test("bounding the root diagnostic leaves caller limits in effect for accepted mappings", () => {
  const value = `${"[".repeat(64)}0${"]".repeat(64)}`;
  const limits = { maxDepth: 65 };
  const at = { line: 1, column: 1 };
  expect(problem(`{x: ${value}}`, limits)).toEqual({ code: "line", at });
  expect(problem(`{x: ${value}}`, { maxDepth: Number.POSITIVE_INFINITY })).toEqual({ code: "line", at });
  expect(() => readYamlDocument(`x: ${value}`, plain, limits)).not.toThrow();
  expect(problem("{x: [0]}", { maxDepth: 1 })).toEqual({ code: "line", at });
  expect(problem("{}", { maxDepth: 0 })).toEqual({ code: "depth", limit: 0, at });
  expect(problem("{}", { maxBytes: 1 })).toEqual({ code: "size", bytes: 2, limit: 1 });
});
test("duplicate keys retain their locations inside an accepted mapping", () => {
  expect(problem("{name: shop, name: other}")).toEqual({ code: "line", at: { line: 1, column: 1 } });
  expect(problem("x: {a: 1, a: 2}")).toEqual({
    code: "duplicate-key",
    key: "a",
    first: { line: 1, column: 5 },
    at: { line: 1, column: 11 },
  });
});
test.each([
  ["a: True\n#\r", "line-break", 2, 2],
  ["a:\n \tb: 0", "tab", 2, 2],
  ["x: |\n  a\n \t\n\n    b", "tab", 3, 2],
  ["x: [a,,b]", "flow", 1, 4],
  ["{name: shop", "line", 1, 1],
  ["{name: }", "line", 1, 1],
  ["{{ private }}", "line", 1, 1],
  ["{}\nname: shop", "line", 2, 1],
  ["k:\n  malformed", "line", 2, 3],
  ["a: x\n  b: y", "indentation", 2, 3],
  ["x:y", "colon-space", 1, 3],
  ["x:\n  -", "empty-item", 2, 3],
  ["x:\n  - - two", "nested-sequence", 2, 5],
  ["x: 0\nx: 1", "duplicate-key", 2, 1],
  ["a: True", "scalar", 1, 4],
  ['a: "b"x', "quoted", 1, 7],
  ["a: [b: c]", "flow", 1, 6],
  ["a: |2", "block-scalar", 1, 4],
  ["a: !override", "tag", 1, 4],
  ["a: &b 1\nc: &b 2", "anchor", 2, 4],
  ["a: *b", "alias", 1, 4],
  ["<<: 1", "merge", 1, 4],
] as const)("%s reports %s at %d:%d", (text, code, line, column) => {
  expect(problem(text)).toMatchObject({ code, at: { line, column } });
});
test.each([
  ["x: &a &b v", 7],
  ["x: [&a &b v]", 8],
] as const)("rejects stacked anchors in %s", (text, column) => {
  expect(problem(text)).toEqual({ code: "anchor", form: "second", name: "b", at: { line: 1, column } });
});
test("flow mapping entries carry the spans of their own key, colon, and value", () => {
  const text = "x:\n  - {a: 1, 'b c' :  {d: &e [2]}} # tail";
  const doc = readYamlDocument(text, landofile);
  const list = yamlChild(doc.root, "x")?.value;
  const outer = list && yamlChild(list, 0)?.value;
  const entry = outer && yamlChild(outer, "b c");
  const inner = entry && yamlChild(entry.value, "d");
  if (!outer || !entry || !inner || !("keySpan" in entry) || !("keySpan" in inner))
    throw new Error("Expected nested flow entries");
  const slice = (s: YamlSpan) => text.slice(s.start, s.end);
  expect(outer).toMatchObject({ kind: "mapping", style: "flow" });
  expect(slice(outer)).toBe("{a: 1, 'b c' :  {d: &e [2]}}");
  expect(slice(entry.keySpan)).toBe("'b c'");
  expect(text.slice(entry.colon - 1, entry.value.start)).toBe(":  ");
  expect(slice(entry.value)).toBe("{d: &e [2]}");
  expect(slice(inner.value)).toBe("&e [2]");
});
test("an empty flow mapping counts toward the 64-level collection limit", () => {
  const nested = (lists: number) => `x: ${"[".repeat(lists)}{}${"]".repeat(lists)}`;
  // The root mapping and the innermost {} each account for one level.
  expect(() => readYamlDocument(nested(62), landofile)).not.toThrow();
  expect(problem(nested(63))).toEqual({ code: "depth", limit: 64, at: { line: 1, column: 67 } });
});
test("alias depth is independent of collection depth", () => {
  expect(problem("a: &a 1\nb: &b *a\nc: *b", { maxDepth: 1 })).toEqual({
    code: "alias-limit",
    form: "depth",
    limit: 1,
    at: { line: 2, column: 7 },
  });
});
for (const [name, policy] of Object.entries({ landofile, plain })) {
  test(`${name}: compact fields align with the first key and can nest next-line lists`, () => {
    const text = "items:\n  -   first:\n        nested:\n          [42]\n      second: yes";
    expect(yamlDocumentValue(readYamlDocument(text, policy))).toEqual({
      items: [{ first: { nested: [42] }, second: "yes" }],
    });
    expect(() => readYamlDocument(text.replace("      second", "    second"), policy)).toThrow(
      expect.objectContaining({ problem: { code: "indentation", at: { line: 5, column: 5 } } }),
    );
    expect(() => readYamlDocument("items:\n  -\n    a: 1", policy)).toThrow(
      expect.objectContaining({ problem: { code: "empty-item", at: { line: 2, column: 3 } } }),
    );
  });
  test(`${name}: byte preflight precedes parsing; nested flow depth is bounded`, () => {
    expect(() => readYamlDocument("é:\t", policy, { maxBytes: 3 })).toThrow(
      expect.objectContaining({ problem: { code: "size", limit: 3, bytes: 4 } }),
    );
    expect(() => readYamlDocument("x: {a: {b: 0}}", policy, { maxDepth: 2 })).toThrow(
      expect.objectContaining({ problem: { code: "depth", limit: 2, at: { line: 1, column: 8 } } }),
    );
    expect(() => readYamlDocument("x: [[0]]", policy, { maxDepth: 2 })).toThrow(
      expect.objectContaining({ problem: { code: "depth", limit: 2, at: { line: 1, column: 5 } } }),
    );
  });
}
