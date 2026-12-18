import { describe, expect, test } from "bun:test";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";

import {
  summarizeInvocationArgv,
  summarizeInvocationFlags,
  summarizeInvocationRecord,
} from "../../src/cli/invocation-summary.ts";

describe("lifecycle invocation argv summary", () => {
  test("masks inline and separated secret-like long flag values", () => {
    // Given
    const argv = [
      "start",
      "--service",
      "appserver",
      "--password=hunter2",
      "--passwd=passwd-value",
      "--secret=secret-value",
      "--api_key",
      "key-value",
      "--apikey=apikey-value",
      "--api-key=api-key-value",
      "--registry-token",
      "token-value",
      "--credential=credential-value",
      "--bearer=bearer-value",
      "--authorization=Bearer opaque",
      "--auth-key",
      "auth-value",
    ];

    // When
    const summary = summarizeInvocationArgv(argv);

    // Then
    expect(summary).toEqual([
      "[redacted]",
      "--service",
      "[redacted]",
      "--password=[redacted]",
      "--passwd=[redacted]",
      "--secret=[redacted]",
      "--api_key",
      "[redacted]",
      "--apikey=[redacted]",
      "--api-key=[redacted]",
      "--registry-token",
      "[redacted]",
      "--credential=[redacted]",
      "--bearer=[redacted]",
      "--authorization=[redacted]",
      "--auth-key",
      "[redacted]",
    ]);
  });

  test("does not consume a following flag as a separated secret value", () => {
    // Given
    const argv = ["start", "--token", "--verbose", "--service", "appserver"];

    // When
    const summary = summarizeInvocationArgv(argv);

    // Then
    expect(summary).toEqual(["[redacted]", "--token", "--verbose", "--service", "[redacted]"]);
  });

  test("collapses the opaque passthrough tail into one count-bearing placeholder", () => {
    // Given
    const argv = ["start", "--service", "appserver", "--", "hunter2", "--token", "opaque"];

    // When
    const summary = summarizeInvocationArgv(argv);

    // Then
    expect(summary).toEqual([
      "[redacted]",
      "--service",
      "[redacted]",
      "--",
      "[redacted] (3 passthrough args)",
    ]);
  });

  test("retains record shape without retaining non-boolean values", () => {
    expect(
      summarizeInvocationRecord({
        service: "appserver",
        retries: 3,
        verbose: true,
        services: ["appserver", "database"],
      }),
    ).toEqual({
      service: "[redacted]",
      retries: "[redacted]",
      verbose: true,
      services: "[redacted] (2 values)",
    });
  });

  test("preserves safe declared and dispatcher flag values while masking free text, sensitive, secret-named, and undeclared flags (#3223)", () => {
    const definitions = {
      service: { type: "option" },
      tail: { type: "option", valueType: "integer" as const },
      follow: { type: "boolean" },
      source: { type: "option", options: ["service", "proxy"], multiple: true },
      header: { type: "option", options: ["a", "b"], sensitive: true },
      token: { type: "option", options: ["a", "b"] },
      mode: { type: "option", options: ["fast", "safe"] },
    };

    expect(
      summarizeInvocationFlags(
        {
          format: "json",
          json: true,
          renderer: "plain",
          color: "never",
          "log-level": "debug",
          service: "appserver",
          tail: 50,
          follow: true,
          source: ["service", "proxy"],
          header: "a",
          token: "a",
          mode: "fast",
          unknown: "value",
        },
        definitions,
      ),
    ).toEqual({
      format: "json",
      json: true,
      renderer: "plain",
      color: "never",
      "log-level": "debug",
      service: "[redacted]",
      tail: 50,
      follow: true,
      source: ["service", "proxy"],
      header: "[redacted]",
      token: "[redacted]",
      mode: "fast",
      unknown: "[redacted]",
    });

    expect(
      collectSensitiveInputTokens(
        {
          header: "secret-header",
          token: "secret-token",
          defaultSecretStore: "env",
          mode: "fast",
          service: "web",
        },
        definitions,
      ),
    ).toEqual(["secret-header", "secret-token"]);
  });

  test("dispatcher selections take precedence over colliding command flags (#3223)", () => {
    const definitions = {
      format: { type: "option", sensitive: true },
      renderer: { type: "option", sensitive: true },
      color: { type: "option", sensitive: true },
      "log-level": { type: "option", sensitive: true },
      note: { type: "option", sensitive: true },
    };

    expect(
      summarizeInvocationFlags(
        {
          format: "command-secret",
          renderer: "command-secret",
          color: "command-secret",
          "log-level": "command-secret",
          note: "private-note",
        },
        definitions,
        {
          format: "json",
          renderer: "plain",
          color: "never",
          "log-level": "debug",
        },
      ),
    ).toEqual({
      format: "json",
      renderer: "plain",
      color: "never",
      "log-level": "debug",
      note: "[redacted]",
    });
  });
});
