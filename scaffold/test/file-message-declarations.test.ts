import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { compileFileMessageDeclarations } from "../src/file-message-declarations.ts";

const compile = (declarations: unknown, hasDefaultFiles: boolean) =>
  Result.getOrThrow(compileFileMessageDeclarations({ declarations, hasDefaultFiles }));

describe("file and message declaration compilation", () => {
  test("prepends the default file set before authored messages", () => {
    const message = { message: "Welcome {{ answers.name }}" };
    expect(compile([message], true)).toEqual([{ files: { directory: "files" } }, message]);
  });

  test("inserts only the default file set into an empty declaration", () => {
    expect(compile([], true)).toEqual([{ files: { directory: "files" } }]);
  });

  test("does not invent a file set when the default directory is absent", () => {
    const message = { message: "Done" };
    expect(compile([message], false)).toEqual([message]);
    expect(compile([], false)).toEqual([]);
  });

  test("defaults an explicit file set even if the default directory is absent", () => {
    expect(compile([{ files: {} }], false)).toEqual([{ files: { directory: "files" } }]);
  });

  test("keeps mixed declaration order and defaults only an omitted directory", () => {
    const declarations = [
      { message: "Before" },
      { files: {}, id: "base", group: "project" },
      { message: "{{ values.summary }}", when: "answers.verbose" },
      { files: { directory: "extras" }, id: "extra", when: "answers.extra", group: "project" },
      { message: "After" },
    ] as const;
    expect(compile(declarations, true)).toEqual([
      declarations[0],
      { ...declarations[1], files: { directory: "files" } },
      declarations[2],
      declarations[3],
      declarations[4],
    ]);
  });

  test("an explicit conditional file set suppresses implicit insertion without evaluating the condition", () => {
    const file = { files: { directory: "extras" }, when: "false" };
    expect(compile([file], true)).toEqual([file]);
  });

  test("does not modify a frozen composed declaration or alias its declaration objects", () => {
    const parent = Object.freeze({ files: Object.freeze({}), id: "parent" });
    const child = Object.freeze({ id: "child", message: "Done" });
    const declarations = Object.freeze([parent, child]);
    const compiled = compile(declarations, true);
    expect(compiled).toEqual([{ ...parent, files: { directory: "files" } }, child]);
    expect(declarations).toEqual([parent, child]);
    expect(compiled[0]).not.toBe(parent);
    expect(compiled[1]).not.toBe(child);
    expect(compiled[0] && "files" in compiled[0] && compiled[0].files).not.toBe(parent.files);
    expect(compile(compiled, true)).toEqual(compiled);
  });

  for (const [name, declarations] of [
    ["scalar file set", [{ files: "extras" }]],
    ["message object", [{ message: { text: "Hello" } }]],
    ["two kinds", [{ files: {}, message: "Hello" }]],
    ["unknown step field", [{ message: "Hello", extra: "value" }]],
    ["non-string directory", [{ files: { directory: 4 } }]],
    ["empty directory", [{ files: { directory: "" } }]],
    ["uncomposed before placement", [{ files: {}, before: "base" }]],
    ["uncomposed after placement", [{ message: "Hello", after: "base" }]],
    ["unknown file field", [{ files: { extra: "value" } }]],
    ["malformed later declaration", [{ message: "Hello" }, { files: { directory: null } }]],
    ["not a list", { files: {} }],
  ] as const) {
    test(`rejects ${name} without returning compiled steps`, () => {
      expect(Result.isFailure(compileFileMessageDeclarations({ declarations, hasDefaultFiles: true }))).toBe(
        true,
      );
    });
  }
});
