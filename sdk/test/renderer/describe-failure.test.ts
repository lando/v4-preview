import { expect, test } from "bun:test";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { SecretsUnavailableError } from "@lando/sdk/errors";
import { describeFailure } from "@lando/sdk/renderer";
import { createRedactor } from "@lando/sdk/secrets";

test("describes the headline and all issues, but only the first issue in the summary", () => {
  const diagnostic = taggedErrorJson({
    _tag: "ConfigError",
    message: "Invalid config (2 issues).",
    remediation: "Fix config.",
    issues: [
      { path: ["color"], message: "Expected a color mode." },
      { path: ["provider"], message: "Expected a provider." },
    ],
  });

  const description = describeFailure(diagnostic);

  expect(description.headline).toBe("Invalid config (2 issues).");
  expect(description.issueLines).toEqual(["color: Expected a color mode.", "provider: Expected a provider."]);
  expect(description.summary).toBe("Invalid config (2 issues). color: Expected a color mode.");
});

test("finds issues recursively even when an earlier failure has no issues", () => {
  const diagnostic = taggedErrorJson({
    _tag: "LandofileLoadError",
    message: "Load failed.",
    remediation: "Fix the Landofile.",
    failures: [
      { _tag: "ParseError", message: "Malformed YAML.", remediation: "Fix YAML." },
      {
        _tag: "LoadError",
        message: "Layer failed.",
        remediation: "Fix layer.",
        failures: [
          {
            _tag: "ConfigError",
            message: "Invalid config (1 issue).",
            remediation: "Fix config.",
            issues: [{ path: ["services", "web"], message: "Expected a service type." }],
          },
        ],
      },
    ],
  });

  const description = describeFailure(diagnostic);

  expect(description.issueLines).toEqual(["services.web: Expected a service type."]);
  expect(description.summary).toBe("Load failed. services.web: Expected a service type.");
});

test("keeps the headline alone when no structured issues exist", () => {
  const diagnostic = taggedErrorJson({
    _tag: "LoadError",
    message: "Load failed.",
    remediation: "Fix the Landofile.",
    failures: [{ _tag: "ParseError", message: "Malformed YAML.", remediation: "Fix YAML." }],
  });

  const description = describeFailure(diagnostic);

  expect(description.issueLines).toEqual([]);
  expect(description.summary).toBe("Load failed.");
});

test.each([
  [{ line: 4, column: 7 }, "/app/.lando.yml:4:7"],
  [{ line: 4 }, "/app/.lando.yml:4"],
  [{ column: 7 }, "/app/.lando.yml"],
])("formats only coordinates anchored to a source line: %j", (coordinates, location) => {
  const source = { file: "/app/.lando.yml", layer: "canonical", path: ["image"] };
  const diagnostic = taggedErrorJson({
    _tag: "LandofileValidationError",
    message: "Invalid Landofile.",
    issues: [{ ...coordinates, source, path: ["image"], message: "Expected string." }],
  });
  expect(describeFailure(diagnostic).issueLines).toEqual([`${location}: image: Expected string.`]);
});

test("redacts the secret value without hiding the message at a secret-named path", () => {
  const diagnostic = taggedErrorJson({
    _tag: "ConfigError",
    message: "Invalid config (1 issue).",
    remediation: "Fix config.",
    issues: [
      {
        path: ["services", "web", "environment", "API_TOKEN"],
        message: "Unexpected value planted-secret.",
      },
    ],
  });

  const description = describeFailure(
    diagnostic,
    createRedactor("secrets", { values: ["planted-secret"] }).redactString,
  );

  expect(description.issueLines).toEqual([
    "services.web.environment.API_TOKEN: Unexpected value [redacted].",
  ]);
  expect(description.summary).not.toContain("planted-secret");
});

test("puts each secret that is missing on one line with its services and how to provide it", () => {
  const diagnostic = taggedErrorJson({
    _tag: "SecretsUnavailableError",
    message: "Some secrets that this app needs are not available.",
    remediation: "Provide each listed secret, then run the command again.",
    failures: [
      {
        _tag: "SecretNotFoundError",
        id: "API_KEY",
        services: ["web", "worker"],
        message: "Secret 'API_KEY' was not found in the environment.",
        remediation: "Set the environment variable LANDO_SECRET_API_KEY to provide it.",
      },
    ],
  });

  const wrapped = taggedErrorJson({
    _tag: "ScratchAppError",
    message: "Unable to start scratch app demo.",
    remediation: "Provide each listed secret, then run the command again.",
    cause: diagnostic,
  });

  for (const error of [diagnostic, wrapped])
    expect(describeFailure(error).failureLines).toEqual([
      "web, worker: Secret 'API_KEY' was not found in the environment. Set the environment variable LANDO_SECRET_API_KEY to provide it.",
    ]);
});

test("redaction keeps the ids of missing secrets in machine output", () => {
  const error = new SecretsUnavailableError({
    message: "Some secrets that this app needs are not available.",
    remediation: "Provide each listed secret, then run the command again.",
    failures: [
      {
        _tag: "SecretNotFoundError",
        id: "API_KEY",
        services: ["web"],
        message: "Secret 'API_KEY' was not found in the environment.",
        remediation: "Set the environment variable LANDO_SECRET_API_KEY to provide it.",
      },
    ],
  });
  expect(createRedactor("secrets").redactValue(taggedErrorJson(error))).toMatchObject({
    failures: [{ id: "API_KEY", services: ["web"] }],
  });
});
