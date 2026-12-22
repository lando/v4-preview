import { describe, expect, test } from "bun:test";
import { mergeConfigText } from "../../src/config-write/merge.ts";

const merge = (base: string, ours: string, theirs: string) => mergeConfigText({ base, ours, theirs });

const base = "name: app\nrecipe: lamp\nconfig:\n  php: '8.3'\nservices:\n  web:\n    type: php\n";

describe("mergeConfigText", () => {
  test("combines changes to separate parts of the file", () => {
    const ours = base.replace("name: app", "name: renamed");
    const theirs = base.replace("    type: php\n", "    type: nginx\n");
    expect(merge(base, ours, theirs)).toEqual({
      kind: "clean",
      text: "name: renamed\nrecipe: lamp\nconfig:\n  php: '8.3'\nservices:\n  web:\n    type: nginx\n",
    });
  });

  test("keeps additions from both sides at different places", () => {
    const ours = `x-ours: 1\n${base}`;
    const theirs = `${base}x-theirs: 2\n`;
    expect(merge(base, ours, theirs)).toEqual({
      kind: "clean",
      text: `x-ours: 1\n${base}x-theirs: 2\n`,
    });
  });

  test("conflicts when both sides change the same line differently", () => {
    expect(
      merge(base, base.replace("php: '8.3'", "php: '8.4'"), base.replace("php: '8.3'", "php: '8.2'")),
    ).toEqual({ kind: "conflict" });
  });

  test("conflicts when the changes touch adjacent lines", () => {
    const ours = base.replace("recipe: lamp", "recipe: lemp");
    const theirs = base.replace("config:\n", "configs:\n");
    expect(merge(base, ours, theirs)).toEqual({ kind: "conflict" });
  });

  test("accepts the same change made on both sides", () => {
    const changed = base.replace("php: '8.3'", "php: '8.4'");
    const ours = `${changed}x-ours: 1\n`;
    const theirs = changed;
    expect(merge(base, ours, theirs)).toEqual({ kind: "clean", text: ours });
    expect(merge(base, changed, changed)).toEqual({ kind: "clean", text: changed });
  });

  test("conflicts on different insertions at the same line, accepts identical ones", () => {
    const at = (line: string) => base.replace("services:\n", `${line}services:\n`);
    expect(merge(base, at("x-a: 1\n"), at("x-b: 2\n"))).toEqual({ kind: "conflict" });
    const both = base.replace("services:\n", "x-a: 1\nservices:\n").replace("name: app\n", "");
    expect(merge(base, at("x-a: 1\n"), base.replace("name: app\n", ""))).toEqual({
      kind: "clean",
      text: both,
    });
  });

  test("merges a deletion with a distant change and conflicts with an overlapping one", () => {
    const deleted = base.replace("services:\n  web:\n    type: php\n", "");
    expect(merge(base, deleted, base.replace("name: app", "name: other"))).toEqual({
      kind: "clean",
      text: deleted.replace("name: app", "name: other"),
    });
    expect(merge(base, deleted, base.replace("type: php", "type: node"))).toEqual({ kind: "conflict" });
  });

  test("merges into an empty base only when the additions agree", () => {
    expect(merge("", "name: a\n", "name: b\n")).toEqual({ kind: "conflict" });
    expect(merge("", "name: a\n", "name: a\n")).toEqual({ kind: "clean", text: "name: a\n" });
  });

  test("preserves CRLF line endings and a missing final newline", () => {
    const crlf = "name: app\r\nrecipe: lamp\r\nconfig:\r\n  php: '8.3'\r\nlast: true";
    const ours = crlf.replace("name: app", "name: renamed");
    const theirs = crlf.replace("  php: '8.3'", "  php: '8.4'");
    expect(merge(crlf, ours, theirs)).toEqual({
      kind: "clean",
      text: "name: renamed\r\nrecipe: lamp\r\nconfig:\r\n  php: '8.4'\r\nlast: true",
    });
  });

  test("merges a very large insertion", () => {
    const inserted = "\n".repeat(700_000);
    expect(merge("a\nb\nc\n", `${inserted}a\nb\nc\n`, "a\nb\nz\n").kind).toBe("clean");
  });
});
