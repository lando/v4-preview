import { describe, expect, test } from "bun:test";
import { Result, Schema, SchemaIssue } from "effect";

import { BuildBlock, LandofileShape, ServiceConfig } from "../../src/schema/landofile.ts";
import { validationIssuesFromSchemaIssue } from "../../src/schema/validation-issue.ts";

const decodeOptions = [{}, { onExcessProperty: "error" }] as const;

const expectAccepted = (input: unknown, expected: typeof BuildBlock.Type): void => {
  const decoded = [
    ...decodeOptions.map((options) => Schema.decodeUnknownSync(BuildBlock)(input, options)),
    ...decodeOptions.map(
      (options) => Schema.decodeUnknownSync(ServiceConfig)({ build: input }, options).build,
    ),
  ];

  for (const value of decoded) expect(value).toEqual(expected);
};

const expectLandofileFailure = (input: unknown, fragments: ReadonlyArray<string>): void => {
  const results: ReadonlyArray<Result.Result<unknown, Schema.SchemaError>> = [
    ...decodeOptions.map((options) => Schema.decodeUnknownResult(BuildBlock)(input, options)),
    ...decodeOptions.map((options) => Schema.decodeUnknownResult(ServiceConfig)({ build: input }, options)),
  ];

  for (const result of results) {
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) continue;
    const message = String(result.failure);
    for (const fragment of fragments) expect(message).toContain(fragment);
  }
};

describe("BuildBlock", () => {
  test('defaults context to "." for a Compose family block', () => {
    // Given
    const input = { dockerfile: "Dockerfile" };

    // When / Then
    expectAccepted(input, { context: ".", dockerfile: "Dockerfile" });
  });

  test("accepts the bare string short form as context", () => {
    // Given
    const input = "./docker";

    // When / Then
    expectAccepted(input, { context: "./docker" });
  });

  test("canonicalizes the args list form splitting on the first =", () => {
    // Given
    const input = { context: ".", args: ["FOO=old", "EMPTY=", "FOO=bar=baz"] };

    // When / Then
    expectAccepted(input, { context: ".", args: { FOO: "bar=baz", EMPTY: "" } });
  });

  test.each(["FOO", "=value"])("rejects invalid args list entry %s at index zero", (value) => {
    // Given / When / Then
    expectLandofileFailure({ context: ".", args: [value] }, ['["args"][0]', "KEY=value"]);
  });

  test.each([null, 2])("rejects invalid args map value %# at its key", (value) => {
    // Given / When / Then
    expectLandofileFailure({ context: ".", args: { FOO: value } }, ['["args"]["FOO"]']);
  });

  test("rejects dockerfile together with dockerfile_inline", () => {
    // Given / When / Then
    expectLandofileFailure({ context: ".", dockerfile: "Dockerfile", dockerfile_inline: "FROM alpine" }, [
      "dockerfile",
      "dockerfile_inline",
    ]);
  });

  test.each([
    ["build scripts", { artifact: "make" }, { artifact: "make" }],
    ["a Dockerfile build", { context: "docker" }, { context: "docker" }],
    ["neither", {}, {}],
  ])("normalizes secret names beside %s without choosing a build", (_label, input, expected) => {
    expectAccepted(
      { ...input, secrets: ["token", { source: "key", target: "id_key", uid: 1000, mode: "0400" }] },
      {
        ...expected,
        secrets: [{ source: "token" }, { source: "key", target: "id_key", uid: 1000, mode: "0400" }],
      },
    );
  });

  test("rejects an empty build block", () => {
    // Given / When / Then
    expectLandofileFailure({}, [
      'Landofile service "build" is empty.',
      "Compose image-build keys",
      "Lando build-script keys",
    ]);
  });

  test("preserves both script phases alongside a Dockerfile", () => {
    // Given / When / Then
    expectAccepted(
      { dockerfile: "Dockerfile", artifact: "echo artifact", app: ["echo app"] },
      { context: ".", dockerfile: "Dockerfile", artifact: "echo artifact", app: ["echo app"] },
    );
  });

  test("fails every mixed Lando and rejected Compose build-key shape before excess keys can be dropped", () => {
    // Given
    const fixtures = [
      { input: { artifact: "x", no_cache: true }, keys: ["artifact", "no_cache"] },
      { input: { app: "x", platforms: ["linux/amd64"] }, keys: ["app", "platforms"] },
      { input: { artifact: "x", "x-builder": { mode: "fast" } }, keys: ["artifact", "x-builder"] },
      {
        input: { artifact: "x", app: "x", no_cache: true, platforms: [], "x-builder": true },
        keys: ["artifact", "app", "no_cache", "platforms", "x-builder"],
      },
    ] as const;

    for (const { input, keys } of fixtures) {
      // When / Then
      const rejected = keys.filter((key) => key !== "artifact" && key !== "app");
      expectLandofileFailure(input, ["Unsupported Compose build key", `["${rejected[0]}"]`]);
      for (const options of decodeOptions) {
        const result = Schema.decodeUnknownResult(BuildBlock)(input, options);
        expect(Result.isFailure(result)).toBe(true);
        if (!Result.isFailure(result)) continue;
        const message = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
          .issues.map(({ message }) => message)
          .join("\n");
        expect(message).not.toContain("build.dockerfile");
      }
    }
  });

  test("fails closed for unsupported Compose-only build keys under default and strict decode", () => {
    // Given
    const fixtures = [
      { no_cache: true },
      { platforms: ["linux/amd64"] },
      { "x-builder": { mode: "fast" } },
    ] as const;

    for (const input of fixtures) {
      for (const options of decodeOptions) {
        // When
        const result = Schema.decodeUnknownResult(BuildBlock)(input, options);

        // Then
        expect(Result.isFailure(result)).toBe(true);
        if (!Result.isFailure(result)) continue;
        expect(Schema.isSchemaError(result.failure)).toBe(true);
        const message = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
          .issues.map(({ message }) => message)
          .join("\n");
        expect(message).not.toContain("Translate build.");
        expect(message).not.toContain("ComposeKeyRejectedError");
      }
    }
  });

  test("rejects mixed families at the Landofile authoring boundary under default and strict decode", () => {
    // Given
    const input = {
      name: "app",
      services: { web: { build: { artifact: "x", no_cache: true } } },
    };

    for (const options of decodeOptions) {
      // When
      const result = Schema.decodeUnknownResult(LandofileShape)(input, options);

      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (!Result.isFailure(result)) continue;
      expect(validationIssuesFromSchemaIssue(result.failure.issue)).toEqual([
        expect.objectContaining({
          kind: "key-name",
          reason: "build.unsupported-key",
          path: ["services", "web", "build", "no_cache"],
        }),
      ]);
    }
  });

  test("decodes a Lando family block", () => {
    // Given
    const input = { app: "echo hi" };

    // When
    const decoded = Schema.decodeUnknownSync(BuildBlock)(input);

    // Then
    expectAccepted(input, { app: "echo hi" });
    expect("context" in decoded).toBe(false);
  });

  test("strict decode after encoding reproduces the normalized build", () => {
    // Given
    const fixtures = [
      { context: "./docker", dockerfile: "Containerfile", args: { FOO: "bar" }, target: "release" },
      { context: ".", dockerfile_inline: "FROM alpine" },
      "./docker",
      { artifact: ["echo artifact"], app: "echo app" },
      { dockerfile_inline: "FROM alpine", artifact: "echo artifact", app: "echo app" },
    ] as const;

    for (const fixture of fixtures) {
      for (const options of [{ onExcessProperty: "error" }] as const) {
        // When
        const decoded = Schema.decodeUnknownSync(BuildBlock)(fixture, options);
        const decodedAgain = Schema.decodeUnknownSync(BuildBlock)(
          Schema.encodeSync(BuildBlock)(decoded, options),
          options,
        );
        const serviceDecoded = Schema.decodeUnknownSync(ServiceConfig)({ build: fixture }, options).build;

        // Then
        expect(decodedAgain).toEqual(decoded);
        expect(serviceDecoded).toEqual(decoded);
      }
    }
  });

  test("the canonical union preserves steps alongside context", () => {
    // Given
    const BuildBlockCanonical = Schema.toType(BuildBlock);

    // When / Then
    expect(Schema.decodeUnknownSync(BuildBlockCanonical)({ artifact: ["x"], context: "." })).toEqual({
      artifact: ["x"],
      context: ".",
    });
    expect(
      Schema.decodeUnknownSync(BuildBlockCanonical)({ context: "." }, { onExcessProperty: "ignore" }),
    ).toEqual({ context: "." });
  });

  test("encodes dockerfileInline back to dockerfile_inline", () => {
    // Given
    const canonical = { context: ".", dockerfileInline: "FROM alpine" };

    // When
    const encoded = Schema.encodeSync(BuildBlock)(canonical);

    // Then
    expect(encoded).toEqual({ context: ".", dockerfile_inline: "FROM alpine" });
  });

  test("ServiceConfig no longer accepts composeBuild", () => {
    // Given / When
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { type: "compose", composeBuild: { context: "." } },
      { onExcessProperty: "error" },
    );

    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(String(result.failure)).toContain("composeBuild");
  });
});
