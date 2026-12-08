import { describe, expect, test } from "bun:test";

import {
  resolveSelectDescriptionWindow,
  resolveSelectPreviewLayout,
} from "../src/opentui/select-preview-layout.ts";

const layout = (input: {
  readonly cols: number;
  readonly rows: number;
  readonly hasPreview: boolean;
  readonly optionCount: number;
  readonly issueRows: number;
  readonly searchRows: number;
}) => resolveSelectPreviewLayout(input);

describe("resolveSelectPreviewLayout", () => {
  test("uses side-by-side preview at 80x24 with descriptions", () => {
    const resolved = layout({
      cols: 80,
      rows: 24,
      hasPreview: true,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).toBe("side");
    expect(resolved.listRows).toBe(12);
    expect(resolved.previewRows).toBe(12);
    expect(resolved.listCols).toBe(24);
    expect(resolved.previewCols).toBeGreaterThanOrEqual(40);
  });

  test("is not side at 70 columns", () => {
    const resolved = layout({
      cols: 70,
      rows: 24,
      hasPreview: true,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).not.toBe("side");
  });

  test("is side at 71 columns", () => {
    const resolved = layout({
      cols: 71,
      rows: 24,
      hasPreview: true,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).toBe("side");
  });

  test("hides preview at 50x18", () => {
    const resolved = layout({
      cols: 50,
      rows: 18,
      hasPreview: true,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).toBe("hide");
  });

  test("stacks preview at 50x19", () => {
    const resolved = layout({
      cols: 50,
      rows: 19,
      hasPreview: true,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).toBe("stack");
  });

  test("fits a short list above its preview without reserving unused list rows", () => {
    const input = {
      cols: 50,
      rows: 13,
      hasPreview: true,
      optionCount: 2,
      issueRows: 0,
      searchRows: 0,
    };
    expect(layout(input)).toMatchObject({ mode: "stack", listRows: 2, previewRows: 4 });
    expect(layout({ ...input, rows: 12 }).mode).toBe("hide");
    expect(layout({ ...input, searchRows: 1 }).mode).toBe("hide");
    expect(layout({ ...input, issueRows: 1 }).mode).toBe("hide");
  });

  test("hides preview when hasPreview is false at 80x24", () => {
    const resolved = layout({
      cols: 80,
      rows: 24,
      hasPreview: false,
      optionCount: 20,
      issueRows: 0,
      searchRows: 0,
    });
    expect(resolved.mode).toBe("hide");
    expect(resolved.previewRows).toBe(0);
  });
});

describe("resolveSelectDescriptionWindow", () => {
  const side = resolveSelectPreviewLayout({
    cols: 80,
    rows: 24,
    hasPreview: true,
    optionCount: 2,
    issueRows: 0,
    searchRows: 0,
  });
  const multiline = "one\ntwo\nthree\nfour\nfive\nsix";
  test("retains compact short descriptions without a navigation hint", () => {
    expect(resolveSelectDescriptionWindow(side, "Choice", "one", 99)).toEqual({
      title: ["Choice"],
      body: ["one"],
      height: 2,
      offset: 0,
      pageSize: 1,
      maxOffset: 0,
    });
  });
  test("gives a small list enough preview rows to page the description", () => {
    const first = resolveSelectDescriptionWindow(side, "Choice", multiline, 0);
    expect(first).toEqual({
      title: ["Choice"],
      body: ["one", "two", "PgUp/Dn 1-2/6"],
      height: 4,
      offset: 0,
      pageSize: 2,
      maxOffset: 4,
    });
    expect(resolveSelectDescriptionWindow(side, "Choice", multiline, 99)).toMatchObject({
      body: ["five", "six", "PgUp/Dn 5-6/6"],
      offset: 4,
    });
    expect(resolveSelectDescriptionWindow(side, "Choice", multiline, -1)).toEqual(first);
  });
  test("keeps paging possible at the minimum actual side pane height", () => {
    const tiny = resolveSelectPreviewLayout({
      cols: 80,
      rows: 8,
      hasPreview: true,
      optionCount: 1,
      issueRows: 0,
      searchRows: 0,
    });
    expect(tiny).toMatchObject({ mode: "side", listRows: 2, previewRows: 2 });
    expect(resolveSelectDescriptionWindow(tiny, "A very long title ".repeat(10), multiline, 0)).toMatchObject(
      {
        title: [],
        body: ["one", "PgUp/Dn 1-1/6"],
        height: 2,
        pageSize: 1,
        maxOffset: 5,
      },
    );
    expect(resolveSelectDescriptionWindow(tiny, "One", multiline, 5)).toMatchObject({
      title: [],
      body: ["six", "PgUp/Dn 6-6/6"],
      offset: 5,
    });
  });
  test("pages a one-row description even when there is no room for a hint", () => {
    const oneRow = { ...side, previewRows: 1 };
    expect(resolveSelectDescriptionWindow(oneRow, "Choice", multiline, 99)).toEqual({
      title: [],
      body: ["six"],
      height: 1,
      offset: 5,
      pageSize: 1,
      maxOffset: 5,
    });
  });
  test("counts explicit title and body lines and measures wide text in terminal cells", () => {
    const narrow = { ...side, previewCols: 12, previewRows: 6 };
    const result = resolveSelectDescriptionWindow(narrow, "First\nSecond", "한글 한글 한글\r\n\r\nlast", 0);
    expect(result.title).toEqual(["First", "Second"]);
    expect(result.body).toEqual(["한글 한글", "한글", "", "last"]);
    expect(result.height).toBe(6);
    for (const row of [...result.title, ...result.body]) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(12);
  });
  test("rewraps and clamps after a layout change, preserving the hidden offset", () => {
    const narrow = { ...side, mode: "stack" as const, previewCols: 24, previewRows: 4 };
    const text = "one two three four five six seven eight nine ten eleven twelve";
    const first = resolveSelectDescriptionWindow(narrow, "Choice", text, 0);
    expect(first.body.join(" ")).toContain("one two three four five");
    const hidden = { ...narrow, mode: "hide" as const, previewRows: 0 };
    expect(resolveSelectDescriptionWindow(hidden, "Choice", multiline, 5)).toMatchObject({
      body: [],
      offset: 5,
      pageSize: 0,
      maxOffset: 0,
    });
    expect(resolveSelectDescriptionWindow(side, "Choice", text, 5).offset).toBe(0);
  });
});
