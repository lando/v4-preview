import { describe, expect, test } from "bun:test";
import { composeServiceDispositions } from "@lando/sdk/landofile";
import { BuildBlock, validationIssuesFromCause } from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue } from "effect";

const supportedBuildKeys = [
  "args",
  "context",
  "dockerfile",
  "dockerfile_inline",
  "secrets",
  "target",
] as const;
const decodeOptions = [{}, { onExcessProperty: "error" }] as const;

const buildValue = (key: string): unknown => {
  switch (key) {
    case "args":
      return { FOO: "bar" };
    case "context":
      return ".";
    case "dockerfile":
      return "Dockerfile";
    case "dockerfile_inline":
      return "FROM scratch";
    case "secrets":
      return ["token"];
    case "target":
      return "release";
    default:
      return true;
  }
};

describe("Compose build-key totality", () => {
  test("every vendored depth-1 build key participates in mixed-family detection", () => {
    // Given
    const depthOneDispositions = Object.entries(composeServiceDispositions)
      .filter(([path]) => /^build\.[^.]+$/u.test(path))
      .map(([path, entry]) => [path.slice("build.".length), entry.disposition] as const);
    const supportedKeySet = new Set<string>(supportedBuildKeys);

    // When
    const normalizedKeys = depthOneDispositions
      .filter(([, disposition]) => disposition === "normalized")
      .map(([key]) => key)
      .sort();
    const rejectedKeys = depthOneDispositions
      .filter(([, disposition]) => disposition === "rejected")
      .map(([key]) => key)
      .sort();

    // Then
    expect(normalizedKeys).toEqual([...supportedBuildKeys].sort());
    expect(rejectedKeys).toEqual(
      depthOneDispositions
        .map(([key]) => key)
        .filter((key) => !supportedKeySet.has(key))
        .sort(),
    );
    expect(depthOneDispositions.some(([, disposition]) => disposition === "preserved")).toBe(false);

    for (const [matrixKey, disposition] of depthOneDispositions) {
      const authoredKey = matrixKey === "x-*" ? "x-totality" : matrixKey;
      const input = { artifact: "x", [authoredKey]: buildValue(matrixKey) };
      for (const options of decodeOptions) {
        const result = Schema.decodeUnknownResult(BuildBlock)(input, options);
        expect(Result.isSuccess(result)).toBe(disposition === "normalized");
        if (!Result.isFailure(result)) continue;
        // Raw formatter consumers still learn which key failed.
        expect(
          SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
            .issues.map(({ message }) => message)
            .join("\n"),
        ).toContain(authoredKey);
        expect(validationIssuesFromCause(result.failure, { input })).toMatchObject([
          { path: [authoredKey], reason: "build.unsupported-key" },
        ]);

        const composeOnlyResult = Schema.decodeUnknownResult(BuildBlock)(
          { [authoredKey]: buildValue(matrixKey) },
          options,
        );
        expect(Result.isSuccess(composeOnlyResult)).toBe(disposition === "normalized");
        if (disposition === "rejected" && Result.isFailure(composeOnlyResult)) {
          expect(
            validationIssuesFromCause(composeOnlyResult.failure, {
              input: { [authoredKey]: buildValue(matrixKey) },
            }),
          ).toMatchObject([{ path: [authoredKey], reason: "build.unsupported-key" }]);
        }
      }
    }
  });
});
