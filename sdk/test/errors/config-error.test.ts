import { expect, test } from "bun:test";
import { ConfigError } from "@lando/sdk/errors";
import { Schema } from "effect";

test("round-trips authored coordinates through JSON", () => {
  const error = new ConfigError({
    message: "Invalid YAML in config file config.yml: Unsupported YAML value at line 2, column 13",
    remediation: "Fix the YAML syntax.",
    line: 2,
    column: 13,
  });
  const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(ConfigError)(error)));
  expect(encoded).toMatchObject({ line: 2, column: 13 });
  expect(Schema.decodeUnknownSync(ConfigError)(encoded)).toMatchObject({ line: 2, column: 13 });
});

test("round-trips errors without an authored location without Bun's stack coordinates", () => {
  const error = new ConfigError({ message: "Invalid config", remediation: "Fix the config." });
  expect(error.line).toBeUndefined();
  expect(error.column).toBeUndefined();
  const encoded = JSON.parse(JSON.stringify(Schema.encodeSync(ConfigError)(error)));
  expect(encoded).not.toHaveProperty("line");
  expect(encoded).not.toHaveProperty("column");
  const decoded = Schema.decodeUnknownSync(ConfigError)(encoded);
  expect(decoded.line).toBeUndefined();
  expect(decoded.column).toBeUndefined();
});
