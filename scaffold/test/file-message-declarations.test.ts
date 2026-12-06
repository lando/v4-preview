import { describe, expect, test } from "bun:test";
import {
  type FileMessageDeclaration,
  compileFileMessageDeclarations,
} from "../src/file-message-declarations.ts";

describe("file and message declaration compilation", () => {
  test("prepends the default file set before authored messages", () => {
    const message = { kind: "message", text: "Welcome {{ answers.name }}" } as const;
    expect(compileFileMessageDeclarations({ declarations: [message], hasDefaultFiles: true })).toEqual([
      { kind: "files", directory: "files" },
      message,
    ]);
  });

  test("inserts only the default file set into an empty declaration", () => {
    expect(compileFileMessageDeclarations({ declarations: [], hasDefaultFiles: true })).toEqual([
      { kind: "files", directory: "files" },
    ]);
  });

  test("does not invent a file set when the default directory is absent", () => {
    const message = { kind: "message", text: "Done" } as const;
    expect(compileFileMessageDeclarations({ declarations: [message], hasDefaultFiles: false })).toEqual([
      message,
    ]);
    expect(compileFileMessageDeclarations({ declarations: [], hasDefaultFiles: false })).toEqual([]);
  });

  test("defaults an explicit file set even if the default directory is absent", () => {
    expect(
      compileFileMessageDeclarations({ declarations: [{ kind: "files" }], hasDefaultFiles: false }),
    ).toEqual([{ kind: "files", directory: "files" }]);
  });

  test("keeps mixed declaration order and defaults only an omitted directory", () => {
    const declarations = [
      { kind: "message", text: "Before" },
      { kind: "files", id: "base", group: "project" },
      { kind: "message", text: "{{ values.summary }}", when: "answers.verbose" },
      { kind: "files", id: "extra", directory: "extras", when: "answers.extra", group: "project" },
      { kind: "message", text: "After" },
    ] as const;
    expect(compileFileMessageDeclarations({ declarations, hasDefaultFiles: true })).toEqual([
      declarations[0],
      { ...declarations[1], directory: "files" },
      declarations[2],
      declarations[3],
      declarations[4],
    ]);
  });

  test("an explicit conditional file set suppresses implicit insertion without evaluating the condition", () => {
    const file = { kind: "files", directory: "extras", when: "false" } as const;
    expect(compileFileMessageDeclarations({ declarations: [file], hasDefaultFiles: true })).toEqual([file]);
  });

  test("does not modify a frozen composed declaration or alias its declaration objects", () => {
    const parent = Object.freeze({ kind: "files", id: "parent" } as const);
    const child = Object.freeze({ kind: "message", id: "child", text: "Done" } as const);
    const declarations = Object.freeze([parent, child] satisfies readonly FileMessageDeclaration[]);
    const input = Object.freeze({ declarations, hasDefaultFiles: true });
    const compiled = compileFileMessageDeclarations(input);
    expect(compiled).toEqual([{ ...parent, directory: "files" }, child]);
    expect(declarations).toEqual([parent, child]);
    expect(compiled[0]).not.toBe(parent);
    expect(compiled[1]).not.toBe(child);
    expect(compileFileMessageDeclarations({ ...input, declarations: compiled })).toEqual(compiled);
  });
});
