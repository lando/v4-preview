import { describe, expect, test } from "bun:test";
import { TemplateFileStepDeclaration, TemplateMessageStepDeclaration } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const strict = { onExcessProperty: "error" } as const;

describe("ordinary template step declarations", () => {
  test("file sets accept an omitted or explicit directory and common metadata", () => {
    const decode = Schema.decodeUnknownSync(TemplateFileStepDeclaration);
    expect(decode({ files: {} }, strict)).toEqual({ files: {} });
    const value = { id: "extras", when: "answers.extra", group: "project", files: { directory: "extras" } };
    expect(decode(value, strict)).toEqual(value);
    expect(Schema.encodeSync(TemplateFileStepDeclaration)(value)).toEqual(value);
  });

  test("messages accept scalar expression text and common metadata", () => {
    const value = {
      id: "welcome",
      when: "answers.verbose",
      group: "project",
      message: "Welcome {{ answers.name }}",
    };
    expect(Schema.decodeUnknownSync(TemplateMessageStepDeclaration)(value, strict)).toEqual(value);
    expect(Schema.encodeSync(TemplateMessageStepDeclaration)(value)).toEqual(value);
  });

  test.each([
    { files: "extras" },
    { files: { directory: 4 } },
    { files: { directory: "" } },
    { files: { extra: "value" } },
    { files: {}, extra: "value" },
    { files: {}, message: "Hello" },
  ])("rejects malformed file declarations: %j", (value) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(TemplateFileStepDeclaration)(value, strict))).toBe(
      true,
    );
  });

  test.each([
    { message: { text: "Hello" } },
    { message: 4 },
    { message: "Hello", extra: "value" },
    { message: "Hello", files: {} },
    { message: "Hello", group: 4 },
  ])("rejects malformed message declarations: %j", (value) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(TemplateMessageStepDeclaration)(value, strict))).toBe(
      true,
    );
  });
});
