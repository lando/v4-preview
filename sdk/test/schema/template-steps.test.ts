import { describe, expect, test } from "bun:test";
import { ComposedTemplateFileStep, ComposedTemplateMessageStep } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const strict = { onExcessProperty: "error" } as const;

describe("composed template steps", () => {
  test("file sets accept an omitted or explicit directory and common metadata", () => {
    const decode = Schema.decodeUnknownSync(ComposedTemplateFileStep);
    expect(decode({ files: {} }, strict)).toEqual({ files: {} });
    const value = { id: "extras", when: "answers.extra", files: { directory: "extras" } };
    expect(decode(value, strict)).toEqual(value);
    expect(Schema.encodeSync(ComposedTemplateFileStep)(value)).toEqual(value);
  });

  test("messages accept scalar expression text and common metadata", () => {
    const value = {
      id: "welcome",
      when: "answers.verbose",
      message: "Welcome {{ answers.name }}",
    };
    expect(Schema.decodeUnknownSync(ComposedTemplateMessageStep)(value, strict)).toEqual(value);
    expect(Schema.encodeSync(ComposedTemplateMessageStep)(value)).toEqual(value);
  });

  test.each([
    { files: "extras" },
    { files: { directory: 4 } },
    { files: { directory: "" } },
    { files: { extra: "value" } },
    { files: {}, extra: "value" },
    { files: {}, group: "project" },
    { files: {}, message: "Hello" },
    { files: {}, before: "base" },
  ])("rejects malformed file declarations: %j", (value) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(ComposedTemplateFileStep)(value, strict))).toBe(true);
  });

  test.each([
    { message: { text: "Hello" } },
    { message: 4 },
    { message: "Hello", extra: "value" },
    { message: "Hello", files: {} },
    { message: "Hello", group: "project" },
    { message: "Hello", after: "base" },
  ])("rejects malformed message declarations: %j", (value) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(ComposedTemplateMessageStep)(value, strict))).toBe(
      true,
    );
  });
});
