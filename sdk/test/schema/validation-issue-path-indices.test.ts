import { expect, test } from "bun:test";
import { ValidationIssue, formatValidationIssuePath, parseValidationIssuePath } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decodeIssue = Schema.decodeUnknownResult(ValidationIssue, { onExcessProperty: "error" });
const encodeIssue = Schema.encodeResult(ValidationIssue);

test.each([
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
])("ValidationIssue rejects invalid path index %d on decode and encode", (index) => {
  const issue = { path: ["entry", index], message: "Invalid value." };
  expect({
    decode: decodeIssue(issue)._tag,
    encode: encodeIssue(issue)._tag,
  }).toEqual({ decode: "Failure", encode: "Failure" });
});

test("ValidationIssue preserves string keys and safe indices, displaying -0 as zero", () => {
  const path = ["a.b", 0, "0", -0, "-1", "", Number.MAX_SAFE_INTEGER];
  const issue = Result.getOrThrow(decodeIssue({ path, message: "Invalid value." }));
  expect(Result.getOrThrow(encodeIssue(issue)).path).toEqual(path);
  const text = formatValidationIssuePath(issue.path);
  expect(parseValidationIssuePath(text)).toEqual(["a.b", 0, "0", 0, "-1", "", Number.MAX_SAFE_INTEGER]);
});
