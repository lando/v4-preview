import { describe, expect, test } from "bun:test";

import {
  appendBlock,
  composeBlock,
  composeFileContent,
  hasFileMarker,
  locateBlockSpan,
  retireBlock,
  spliceBlock,
} from "../src/marker.ts";

describe("managed-file ownership markers", () => {
  test("comment and JSON file markers compose and detect round-trip", () => {
    const textBody = "hello world\n";
    const jsonBody = '{"name":"app"}\n';

    const text = composeFileContent("text", "owner:text", textBody);
    const json = composeFileContent("json", "owner:json", jsonBody);

    expect(hasFileMarker("text", text, "owner:text")).toBe(true);
    expect(hasFileMarker("text", textBody, "owner:text")).toBe(false);
    expect(hasFileMarker("json", json, "owner:json")).toBe(true);
    expect(JSON.parse(json)).toEqual({ name: "app", "x-lando-generated": "owner:json" });
  });

  test("markdown frontmatter stays first while its ownership marker round-trips", () => {
    const body = "---\nname: lando\ndescription: Run app tooling through Lando.\n---\n\n# Run tooling\n";
    const content = composeFileContent("text", "owner:skill", body);

    expect(content.startsWith("---\nname: lando\ndescription: Run app tooling through Lando.\n---\n")).toBe(
      true,
    );
    expect(hasFileMarker("text", content, "owner:skill")).toBe(true);
  });

  test("markdown frontmatter ignores indented block-scalar delimiters with CRLF input", () => {
    const body =
      "---\r\nname: lando\r\ndescription: |\r\n  first line\r\n  ---\r\n  last line\r\n---\r\n\r\n# Run tooling\r\n";
    const content = composeFileContent("text", "owner:skill", body);

    expect(content).toBe(
      [
        "---",
        "name: lando",
        "description: |",
        "  first line",
        "  ---",
        "  last line",
        "---",
        "# lando-generated:owner:skill — managed by Lando; delete this line to adopt this file.",
        "",
        "# Run tooling",
        "",
      ].join("\n"),
    );
    expect(hasFileMarker("text", content, "owner:skill")).toBe(true);
  });

  test("block helpers splice, append, and retire preserving surrounding bytes", () => {
    const block = composeBlock("#", "owner:block", "OWNED=1\n\n");
    const next = composeBlock("#", "owner:block", "OWNED=2\n");
    const content = `before\n\n${block}\nafter\n`;

    const span = locateBlockSpan("#", "owner:block", content);

    expect(block).toBe("# >>> lando:owner:block >>>\nOWNED=1\n# <<< lando:owner:block <<<");
    expect(span.kind).toBe("found");
    expect(span.text).toBe(block);
    expect(spliceBlock(content, span, next)).toBe(`before\n\n${next}\nafter\n`);
    expect(retireBlock(content, span)).toBe("before\nafter\n");
    expect(appendBlock("before\n", block)).toBe(`before\n\n${block}\n`);
  });

  test("JSON values without an object marker slot do not match hasFileMarker", () => {
    expect(hasFileMarker("json", '"value"\n', "owner:json")).toBe(false);
    expect(hasFileMarker("json", "{not-json", "owner:json")).toBe(false);
  });
});
