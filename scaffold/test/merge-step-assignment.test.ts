import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { compileFileMessageDeclarations } from "../src/file-message-declarations.ts";
import { assignMergeSteps } from "../src/merge-step-assignment.ts";

const assign = (declarations: unknown, selectors: readonly (string | undefined)[], hasDefaultFiles = false) =>
  assignMergeSteps({
    steps: Result.getOrThrow(compileFileMessageDeclarations({ declarations, hasDefaultFiles })),
    selectors,
  });

describe("ordinary merge-step association", () => {
  test("uses final step positions and keeps merge order, including repeated assignments", () => {
    const result = assign(
      [
        { message: "Before" },
        { id: "base", files: {} },
        { message: "Between" },
        { id: "extras", files: { directory: "extras" }, when: "false" },
      ],
      ["extras", "base", "extras"],
    );
    expect(Result.getOrThrow(result)).toEqual([3, 1, 3]);
  });

  test("assigns unselected merges to the only explicit files step, regardless of condition", () => {
    expect(
      Result.getOrThrow(
        assign([{ message: "Before" }, { files: {}, when: "false" }], [undefined, undefined]),
      ),
    ).toEqual([1, 1]);
  });

  test("assigns an unselected merge to the implicit files step only when the default directory exists", () => {
    expect(Result.getOrThrow(assign([{ message: "Done" }], [undefined], true))).toEqual([0]);
    expect(assign([{ message: "Done" }], [undefined], false)).toEqual(
      Result.fail({ mergeIndex: 0, kind: "missing" }),
    );
  });

  test("does not treat an implicit step or a message ID as a named files step", () => {
    expect(assign([{ id: "welcome", message: "Hello" }], ["welcome"], true)).toEqual(
      Result.fail({ mergeIndex: 0, kind: "missing" }),
    );
  });

  test("rejects an unselected merge when multiple files steps exist", () => {
    expect(
      assign(
        [
          { files: {}, id: "base" },
          { files: { directory: "extras" }, id: "extras", when: "false" },
        ],
        [undefined],
      ),
    ).toEqual(Result.fail({ mergeIndex: 0, kind: "ambiguous" }));
  });

  test("rejects a named selector matching more than one files step", () => {
    expect(
      assign(
        [
          { files: {}, id: "base" },
          { files: { directory: "extras" }, id: "base" },
        ],
        ["base"],
      ),
    ).toEqual(Result.fail({ mergeIndex: 0, kind: "ambiguous" }));
  });

  test("does not return partial assignments when a later selector is missing", () => {
    expect(assign([{ files: {}, id: "base" }], ["base", "extras"])).toEqual(
      Result.fail({ mergeIndex: 1, kind: "missing" }),
    );
  });

  test("accepts an empty selector list even without file steps", () => {
    expect(Result.getOrThrow(assign([{ message: "Done" }], []))).toEqual([]);
  });

  test("does not mutate the compiled step list or selectors", () => {
    const steps = Object.freeze([
      { message: "Before" },
      { files: Object.freeze({ directory: "files" }), id: "base" },
    ] as const);
    const selectors = Object.freeze(["base", undefined]);
    expect(Result.getOrThrow(assignMergeSteps({ steps, selectors }))).toEqual([1, 1]);
    expect(steps).toEqual([{ message: "Before" }, { files: { directory: "files" }, id: "base" }]);
    expect(selectors).toEqual(["base", undefined]);
  });
});
